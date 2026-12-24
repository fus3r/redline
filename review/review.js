'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const [fragment, hint] = location.hash.slice(1).split('?');
  let key = fragment || sessionStorage.getItem('review-session') || '';
  if (fragment) {
    history.replaceState(null, '', location.pathname);
    sessionStorage.setItem('review-session', key);
  }
  let fr = (localStorage.getItem('language') || navigator.language).startsWith('fr');
  const selectedRun = hint?.startsWith('run=') && decodeURIComponent(hint.slice(4));
  const selectedEdit = hint?.startsWith('edit=') && Number(hint.slice(5));
  let tab = selectedRun ? 'history' : selectedEdit ? 'edits' : hint ? 'notes' : 'rules', data, busy = false;
  const t = (en, french) => fr ? french : en;
  function el(tag, text, props = {}) {
    const node = Object.assign(document.createElement(tag), props);
    if (text != null) node.textContent = text;
    return node;
  }
  function button(label, fn, primary = false) {
    const node = el('button', label, {type: 'button', className: primary ? 'primary' : ''});
    node.addEventListener('click', event => { if (event.isTrusted && !busy) fn(); });
    return node;
  }
  function status(text, fail = false) {
    $('status').setAttribute('role', fail ? 'alert' : 'status');
    $('status').textContent = text;
  }
  async function request(op, body = {}) {
    const reply = await fetch('/review-api', {method: 'POST', credentials: 'omit',
      headers: {'Content-Type': 'application/json', 'X-Redline-Key': key}, body: JSON.stringify({op, ...body})});
    if (reply.status === 400 && ['edits','notes','history'].includes(tab)) throw Error(translate((await reply.json()).error));
    if (!reply.ok) throw Error(reply.status === 403 ? t('Open this desk again with redline review.', 'Rouvrez ce bureau avec redline review.')
      : t('The request failed. Reload to see the latest version.', 'La demande a échoué. Rechargez la page pour voir la dernière version.'));
    return reply.json();
  }
  async function change(op, payload, message) {
    busy = true;
    try {
      data = await request(op, payload);
      render();
      status(message);
      $('section-title').focus();
    } catch (error) { status(error.message, true); } finally { busy = false; }
  }
  const names = () => ({notes:'Notes', edits:t('Edits','Modifications'), history:t('History','Historique'), rules: t('Writing rules', 'Règles de rédaction'), drafts: t('Draft history', 'Historique des brouillons'), prefs: t('Preferences', 'Préférences')});
  function render() {
    document.documentElement.lang = fr ? 'fr' : 'en';
    const heading = t('Writing desk', 'Bureau de rédaction');
    document.title = heading + ' · redline';
    $('heading').textContent = heading;
    $('language').textContent = t('Français', 'English');
    $('language').lang = fr ? 'en' : 'fr';
    const nav = document.querySelector('nav');
    nav.setAttribute('aria-label', t('Review sections', 'Rubriques'));
    nav.replaceChildren(...Object.entries(names()).map(([k, title]) => {
      const n = button(title, () => { tab = k; status(''); if (tab === 'notes') loadNotes(); if (tab === 'edits') loadEdits(); if (tab === 'history') loadHistory(); render(); $('section-title').focus(); });
      if (tab === k) n.setAttribute('aria-current', 'page');
      return n;
    }));
    const content = $('content');
    const title = el('h2', names()[tab], {id: 'section-title', tabIndex: -1});
    content.replaceChildren(title);
    if (!data) return;
    if (tab === 'notes') return drawNotes(content);
    if (tab === 'edits') return drawEdits(content);
    if (tab === 'history') return drawHistory(content);
    if (tab === 'rules') {
      const groups = [['pending', t('Awaiting review', 'À examiner')], ['approved', t('Approved', 'Approuvées')], ['refused', t('Declined', 'Refusées')]];
      for (const [state, label] of groups) {
        const rows = data.rules.filter(r => r.state === state);
        if (!rows.length && state !== 'pending') continue;
        if (state === 'pending') {
          content.append(el('p', rows.length ? label : t('No rules to review. After two applied corrections, ask your agent to run redline learn.',
            'Aucune règle à examiner. Après deux corrections appliquées, demandez à votre agent de lancer redline learn.'), {className: 'help'}));
          content.append(...rows.map(ruleCard));
        } else {
          const group = el('details'); group.append(el('summary', label + ' (' + rows.length + ')'), ...rows.map(ruleCard)); content.append(group);
        }
      }
    } else if (tab === 'drafts') {
      content.append(el('p', t('Applied author corrections per 1,000 words. Each row is a distinct version reviewed on the page.',
        'Corrections de l’auteur appliquées pour 1 000 mots. Chaque ligne représente une version relue sur la page.'), {className: 'help'}));
      if (!data.drafts.length) return content.append(el('p', t('Open an article and press Edit to measure the first draft.', 'Ouvrez un article et choisissez Modifier pour mesurer la première version.')));
      const table = el('table'), head = table.createTHead().insertRow();
      for (const title of [t('Page / draft', 'Page / version'), t('Words', 'Mots'), t('Corrections', 'Corrections'), t('Per 1,000', 'Pour 1 000')]) head.append(el('th', title, {scope: 'col'}));
      const body = table.createTBody(), locale = fr ? 'fr' : 'en';
      for (const d of data.drafts) {
        const row = body.insertRow(), label = row.insertCell();
        label.append(d.path, el('small', d.site + ' · ' + new Date(d.created * 1000).toLocaleString(locale) + ' · #' + d.id));
        for (const v of [d.words, d.corrections, d.rate]) row.insertCell().textContent = v.toLocaleString(locale);
      }
      content.append(table);
    } else {
      const field = el('fieldset'), check = el('input', null, {type: 'checkbox', checked: data.preferences.enabled}), label = el('label');
      label.append(check, ' ' + t('Underline phrases while editing', 'Souligner les expressions pendant la relecture'));
      const id = 'phrases', list = el('textarea', null, {id, rows: 5, value: data.preferences.phrases.join('\n')});
      field.append(label, el('label', t('Your phrases, one per line', 'Vos expressions, une par ligne'), {htmlFor: id}), list,
        button(t('Save preferences', 'Enregistrer'), () => change('preferences', {enabled: check.checked, phrases: list.value.split('\n').map(p => p.trim()).filter(Boolean)}, t('Preferences saved.', 'Préférences enregistrées.')), true));
      const tools = el('div', null, {className: 'tools'}); tools.append(el('h2', t('Keep a copy', 'Conserver une copie')),
        button(t('Export helper history', 'Exporter l’historique local'), async () => {
          try {
            const saved = await request('export'), url = URL.createObjectURL(new Blob([JSON.stringify(saved, null, 2)], {type: 'application/json'}));
            const a = el('a', null, {href: url, download: 'redline-history.json'}); a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
          } catch (e) { status(e.message, true); }
        }));
      content.append(field, tools);
    }
  }
  let edits;
  async function loadEdits() {
    busy = true;
    edits = null;
    try { edits = (await request('edits')).edits; }
    catch (e) { status(e.message, true); }
    finally { busy = false; render(); }
  }
  function drawEdits(content) {
    if (!edits) return;
    if (!edits.length) content.append(el('p', t('No edits are waiting.', 'Aucune modification en attente.'), {className:'help'}));
    // The edit opened from its page comes first.
    for (const c of edits.slice().sort((a, b) => (b.id === selectedEdit) - (a.id === selectedEdit))) {
      const row = el('article', null, {className:'rule run'});
      row.append(el('small', place(c.folder) + ' · ' + c.path, {title: c.folder}), wordingPair(c));
      if (c.reason) row.append(el('p', translate(c.reason), {className:'help'}));
      for (const p of c.places) {
        const item = el('div', null, {className:'place'});
        item.append(el('small', p.file + ':' + p.line), el('p', p.text));
        if (p.proof) item.append(quiet(button(translate(c.reason ? 'Write here' : 'Apply'), () => writeEdit(c.id, p.proof))));
        row.append(item);
      }
      content.append(row);
    }
  }
  async function writeEdit(id, proof) {
    busy = true;
    try {
      entry = await request('apply', {id, proof});
      tab = 'history';
      status('');
      render();
      $('section-title').focus();
    } catch (e) { status(e.message, true); }
    finally { busy = false; }
  }
  // Owner-only Notes. The extension link can preselect notes. It cannot confirm them.
  let notes, choice, plan, timer;
  const translate = text => redlineLanguage(fr ? 'fr' : 'en')(text);
  const providerName = p => p === 'claude' ? 'Claude' : 'Codex';

  async function loadNotes(hint) {
    busy = true;
    try {
      notes = await request('run-notes');
      choice = {agent_id:notes.agents.default, items:[], merge:false};
      plan = null;
      if (hint) {
        const {ids, revisions, agent_id, merge} = JSON.parse(decodeURIComponent(hint));
        if (!ids.length || !ids.every((id,i) => notes.items.some(c => c.id === id && c.revision === revisions[i])) ||
            !notes.agents.profiles.some(p => p.id === agent_id)) throw Error(translate('The selection changed. Review the notes again.'));
        choice = {items:ids.map((id,i) => ({id, revision:revisions[i]})), agent_id, merge};
        plan = await request('prepare-run', choice);
      }
    } catch (e) { status(e.message, true); }
    finally { busy = false; render(); }
  }

  async function reviewNotes() {
    busy = true;
    try {
      plan = await request('prepare-run', choice);
      status('');
      render();
    } catch (e) { status(e.message, true); }
    finally { busy = false; }
  }

  async function confirmRun() {
    busy = true;
    try {
      const {request_id, fingerprint} = plan;
      await request('dispatch', {...choice, request_id, fingerprint, confirmed:true});
      status(t('Run confirmed. See the article for replies.', 'Lancement confirmé. Retrouvez les réponses dans l’article.'));
      await loadNotes();
    } catch (e) { status(e.message, true); }
    finally { busy = false; }
  }

  function drawNotes(content) {
    clearTimeout(timer);
    if (!notes) return;
    const field = el('fieldset', null, {className: plan ? 'plan' : 'pick'});
    if (plan) {
      const p = plan.profile, provider = providerName(p.provider), where = el('p', plan.folder + ' · ', {className: 'folder'});
      where.append(el('span', plan.editing ?
        t('Edits this Git project directly', 'Modifie directement ce projet Git') + ' (' + plan.editing + '/' + plan.count + ')' :
        t('Read-only', 'Lecture seule'), {className: plan.editing ? 'warn' : ''}));
      const exact = [p.model, p.effort && 'effort ' + p.effort].filter(Boolean).join(' · ');
      field.append(el('legend', translate('Review and run')),
        el('p', p.label),
        ...(exact ? [el('p', exact, {className: 'exact'})] : []),
        where,
        el('p', plan.count + (plan.count === 1 ? t(' run', ' exécution') : t(' runs', ' exécutions')) +
          ' · ' + plan.characters + t(' characters', ' caractères')),
        el('p', t('Uses your ' + provider + ' quota.', 'Utilise votre quota ' + provider + '.'), {className: 'quota'}));
    } else {
      const profile = el('select');
      profile.setAttribute('aria-label', translate('Agent profile'));
      for (const p of notes.agents.profiles) profile.append(el('option', p.label, {value:p.id, selected:p.id === choice.agent_id}));
      profile.onchange = () => { if (!busy) choice.agent_id = profile.value; };
      const label = el('label'), merge = el('input', null, {type:'checkbox', checked:choice.merge});
      merge.onchange = () => { if (!busy) choice.merge = merge.checked; };
      label.append(merge, ' ', translate('Merge into one'));
      const controls = el('div', null, {className: 'choose'});
      controls.append(profile, label);
      field.append(el('legend', t('Saved notes', 'Notes enregistrées')), controls);
      if (!notes.items.length) field.append(el('p', translate('No notes here.')));
    }
    const review = button(translate('Review and run'), reviewNotes, true);
    review.disabled = !choice.items.length;
    for (const c of notes.items) {
      const selected = choice.items.some(i => i.id === c.id);
      if (plan && !selected) continue;
      const label = el('label', null, {className: 'note'});
      if (!plan) {
        const check = el('input', null, {type:'checkbox', checked:selected});
        check.onchange = () => {
          if (busy) return;
          choice.items = choice.items.filter(i => i.id !== c.id);
          if (check.checked) choice.items.push({id:c.id, revision:c.revision});
          review.disabled = !choice.items.length;
        };
        label.append(check, ' ');
      }
      label.append(el('span', '#' + c.id + ' · ' + translate(c.intent[0].toUpperCase()+c.intent.slice(1)), {className: 'what'}),
        el('small', ' · ' + c.path + (plan ? '' : ' · ' + place(c.folder)), {title: c.folder}), el('p', c.note), el('p', c.quote, {className: 'quote'}));
      field.append(label);
    }
    const acts = el('div', null, {className: 'actions'});
    if (plan) acts.append(button(t('Confirm run', 'Confirmer le lancement'), confirmRun, true),
      quiet(button(t('Back', 'Retour'), () => { plan = null; render(); })));
    else acts.append(review);
    field.append(acts);
    const list = el('div', null, {className:'tools'});
    content.append(field, list);
    refreshRuns(list);
  }

  async function refreshRuns(list) {
    try {
      const {runs} = await request('run-status');
      if (!list.isConnected) return;
      list.replaceChildren();
      if (runs.length) list.append(el('h2', t('Recent runs', 'Dernières exécutions')));
      let active = false;
      for (const r of runs) {
        const row = el('article', null, {className:'rule run'});
        row.append(el('p', translate(r.profile.label) + ' · ' + r.items.map(i => '#' + i.id).join(', ') + ' · ' + translate(r.state)));
        if (r.error) row.append(el('p', translate(r.error), {role:'alert'}));
        const u = r.usage;
        if (u.input_tokens != null || u.output_tokens != null) row.append(el('small',
          t('Tokens in / out', 'Jetons en entrée / sortie') + ' ' + (u.input_tokens ?? '–') + ' / ' + (u.output_tokens ?? '–')));
        if (u.total_cost_usd != null) row.append(el('small', t('Estimated cost', 'Coût estimé') + ' ' + u.total_cost_usd + ' USD'));
        for (const warning of r.warnings || []) row.append(el('strong', translate(warning), {role:'alert'}));
        if (r.ended) row.append(quiet(button(translate('View diff'), () => loadHistory(r.id))));
        else {
          active = true;
          row.append(quiet(button(translate('Cancel'), async () => {
            try { await request('cancel-run', {id:r.id}); }
            catch (e) { status(e.message, true); }
          })));
        }
        list.append(row);
      }
      if (active) timer = setTimeout(() => refreshRuns(list), 1000);
    } catch (e) { status(e.message, true); }
  }

  // History is an owner-only API. A link can open a run, never choose an action.
  let pastRuns, entry;
  async function loadHistory(id, op = 'run-diff') {
    busy = true;
    tab = 'history';
    status('');
    try {
      if (id) entry = await request(op, {id});
      else { entry = null; pastRuns = (await request('history')).runs; }
      render();
      $('section-title').focus();
    } catch (e) { status(e.message, true); }
    finally { busy = false; }
  }

  function drawHistory(content) {
    if (entry) content.append(quiet(button(t('All runs','Toutes les exécutions'), () => loadHistory())));
    if (!entry && !pastRuns?.length) content.append(el('p', t('No finished runs.', 'Aucune exécution terminée.')));
    for (const r of entry ? [entry] : pastRuns || []) {
      const row = el('article', null, {className:'rule run'});
      row.append(el('h3', r.items.map(i => '#' + i.id + ' · ' + translate(i.intent[0].toUpperCase()+i.intent.slice(1))).join(', ')),
        // The exact model, effort, folder and run id stay on hover: the label already names the model in words.
        el('p', [translate(r.profile.label), translate(r.run_state), r.state && translate(r.state)].filter(Boolean).join(' · '),
          {title: [r.profile.model, r.profile.effort].filter(Boolean).join(' · ')}),
        el('small', new Date(r.ended * 1000).toLocaleString(fr ? 'fr' : 'en') + ' · ' + place(r.folder),
          {title: r.folder + '\n' + r.id}));
      for (const warning of r.warnings || []) row.append(el('p', translate(warning), {role:'alert'}));
      if (r.error) row.append(el('p', translate(r.error), {role:'alert'}));
      content.append(row);
      if (!entry) {
        for (const f of r.files) row.append(stats('p', f));
        row.append(quiet(button(translate('View diff'), () => loadHistory(r.id))));
        continue;
      }
      for (const i of r.items) if (i.note) row.append(el('p', '#' + i.id + ' · ' + i.note, {className: 'asked'}));
      for (const result of r.results) row.append(el('p', '#' + result.id + ' · ' + (r.mode === 'direct' ? translate(result.message) : result.message), {className: 'answer'}));
      for (const c of r.conflicts) {
        row.append(el('p', c.path + ' · ' + translate(c.reason), {role:'alert'}));
        for (const path of c.written || []) row.append(el('p', t('Already written','Déjà modifié') + ' · ' + path));
        if (c.hunks) row.append(conflictView(c.hunks));
      }
      if (!r.files.length) row.append(el('p', t('No recorded file changes.', 'Aucune modification enregistrée.')));
      for (const f of r.files) {
        const file = el('details', null, {open:true});
        file.append(stats('summary', f));
        for (const warning of f.warnings) file.append(el('strong', translate(warning), {role:'alert'}));
        if (f.mixed) file.append(el('p', translate('The edits do not account for the whole change. Automatic undo is disabled.'), {role:'alert'}),
          el('pre', JSON.stringify(f.evidence, null, 2), {className: 'evidence'}));
        file.append(diffView(f.diff));
        row.append(file);
      }
      for (const a of r.actions) row.append(el('p', new Date(a.time * 1000).toLocaleString(fr ? 'fr' : 'en') +
        ' · ' + (a.action === 'undo' ? t('Undo','Annuler') : t('Redo','Rétablir')) + ' · ' + translate(a.state), {className: 'log'}));
      const action = {applied:'undo', redone:'undo', undone:'redo', conflict:r.retry}[r.state];
      if (action) {
        const acts = el('div', null, {className: 'actions'});
        acts.append(button(action === 'undo' ? t('Undo','Annuler') : t('Redo','Rétablir'), () => loadHistory(r.id, action + '-run'), true));
        row.append(acts);
      }
    }
  }

  // Presentation only. Secondary commands read as words; file counts and diffs keep their exact text.
  function quiet(node) { node.className = 'link'; return node; }
  // The project as the extension names it: its last two folders. The full path stays in the tooltip.
  const place = folder => folder.split('/').filter(Boolean).slice(-2).join('/');
  function stats(tag, f) {
    const node = el(tag, f.path + ' · ');
    node.append(el('span', '+' + f.added, {className: 'plus'}), ' ', el('span', '−' + f.removed, {className: 'minus'}));
    return node;
  }
  const tokens = text => text.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) || [];
  // Words removed from and added to one replaced line, by longest common subsequence.
  function wordDiff(before, after) {
    const a = tokens(before), b = tokens(after), n = a.length, m = b.length;
    if (n * m > 400000) return null;
    const best = Array.from({length: n + 1}, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      best[i][j] = a[i] === b[j] ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
    const gone = [], added = [];
    for (let i = 0, j = 0; i < n || j < m;) {
      if (i < n && j < m && a[i] === b[j]) { gone.push([a[i++], false]); added.push([b[j++], false]); }
      else if (j < m && (i === n || best[i][j + 1] >= best[i + 1][j])) added.push([b[j++], true]);
      else gone.push([a[i++], true]);
    }
    return [gone, added];
  }
  function marked(parts, tag) {
    // A space between two changed words belongs to the change, so "far more" reads as one edit.
    parts.forEach((p, k) => { if (!p[1] && /^\s+$/.test(p[0]) && parts[k - 1]?.[1] && parts[k + 1]?.[1]) p[1] = true; });
    const runs = [];
    for (const [text, changed] of parts) {
      if (runs.length && runs[runs.length - 1][1] === changed) runs[runs.length - 1][0] += text;
      else runs.push([text, changed]);
    }
    // Mark the words themselves, not the spaces around them.
    return runs.flatMap(([text, changed]) => {
      const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
      return changed && core ? [lead, el(tag, core), trail].filter(part => part !== '') : [text];
    });
  }
  function diffLine(text, kind, parts) {
    const node = el('span', null, {className: 'line ' + kind + (parts ? '' : ' whole')});
    node.append(el('span', text.slice(0, 1), {className: 'mark'}));
    if (parts) node.append(...marked(parts, kind === 'gone' ? 'del' : 'ins'));
    else node.append(text.slice(1));
    return node;
  }
  function lines(pre, text, draw) {
    const all = text.split('\n'), last = all[all.length - 1] === '' ? all.pop() : null;
    const nodes = draw(all);
    nodes.forEach((node, k) => { if (k) pre.append('\n'); pre.append(node); });
    if (last != null) pre.append('\n');
    return pre;
  }
  function diffView(text) {
    return lines(el('pre', null, {className: 'diff'}), text, all => {
      const nodes = [];
      let hunk = false;
      for (let k = 0; k < all.length; k++) {
        const line = all[k];
        if (!hunk || line.startsWith('@@') || line.startsWith('\\')) {
          hunk ||= line.startsWith('@@');
          nodes.push(el('span', line, {className: 'line meta'}));
          continue;
        }
        if (line[0] !== '-' && line[0] !== '+') { nodes.push(diffLine(line, 'same', null)); continue; }
        const gone = [], added = [];
        while (k < all.length && all[k][0] === '-') gone.push(all[k++]);
        while (k < all.length && all[k][0] === '+') added.push(all[k++]);
        k--;
        const pairs = gone.slice(0, added.length).map((g, i) => wordDiff(g.slice(1), added[i].slice(1)));
        gone.forEach((g, i) => nodes.push(diffLine(g, 'gone', pairs[i]?.[0])));
        added.forEach((a, i) => nodes.push(diffLine(a, 'new', pairs[i]?.[1])));
      }
      return nodes;
    });
  }
  function conflictView(text) {
    let inside = false;
    return lines(el('pre', null, {className: 'diff conflict'}), text, all => all.map(line => {
      const fence = /^([<|=>])\1{6}( |$)/.test(line);
      if (line.startsWith('<<<<<<<')) inside = true;
      const node = el('span', line, {className: 'line ' + (fence ? 'fence' : inside ? 'inside' : 'same')});
      if (line.startsWith('>>>>>>>')) inside = false;
      return node;
    }));
  }

  function wordingPair(pair) {
    const item = el('div', null, {className: 'pair'});
    for (const [label, value] of [[t('Original', 'Original'), pair.before], [t('Your wording', 'Votre version'), pair.after]]) {
      const side = el('div'); side.append(el('small', label + ' · #' + pair.id), el('p', value || t('Text removed', 'Texte supprimé'))); item.append(side);
    }
    return item;
  }
  function ruleCard(r) {
    const card = el('article', null, {className: 'rule'}), rid = 'rule-' + r.id;
    const field = el('textarea', null, {id: rid, rows: 2, maxLength: 500, value: r.wording});
    card.append(el('label', t('Rule', 'Règle') + ' ' + r.id, {htmlFor: rid}), field);
    const examples = el('div', null, {className: 'examples'});
    examples.append(...r.evidence.map(wordingPair));
    const acts = el('div', null, {className: 'actions'});
    const decide = state => change('decide', {id: r.id, state, wording: field.value, updated: r.updated},
      state === 'approved' ? t('Approved for future drafts.', 'Règle approuvée pour les prochains textes.') : t('Rule declined.', 'Règle refusée.'));
    acts.append(button(r.state === 'approved' ? t('Save rule', 'Enregistrer') : t('Approve rule', 'Approuver'), () => decide('approved'), true));
    if (r.state !== 'refused') acts.append(button(t('Decline', 'Refuser'), () => decide('refused')));
    card.append(examples, acts); return card;
  }
  $('language').addEventListener('click', e => { if (e.isTrusted) { fr = !fr; localStorage.setItem('language', fr ? 'fr' : 'en'); render(); } });
  render();
  request('list').then(result => { data = result; if (selectedRun) loadHistory(selectedRun); else if (tab === 'edits') loadEdits(); else if (tab === 'notes') loadNotes(hint); else render(); }).catch(err => status(err.message, true));
})();
