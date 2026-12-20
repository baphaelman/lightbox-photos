/* Shared galleries: send friends a link to a group of photos (a trip, an event).
   A gallery follows an album or tag (optionally only the starred photos), plus photos you add,
   minus photos you take out. Putting it online freezes what friends see until you press Update. */

S.shares = []; S.shareBase = null; S.shareJob = null; S.sharePicks = {}; S.myName = '';

function sharesFromState(j) {
  const sh = j.shares || {};
  S.shares = (sh.galleries || []).slice().reverse();  // newest first
  for (const g of S.shares) { g._added = new Set(g.added); g._removed = new Set(g.removed); }
  S.shareBase = sh.base || null;
  S.myName = sh.myName || '';
  if (sh.job && sh.job.status === 'running' && !shareTimer) { S.shareJob = sh.job; pollShareJob(); }
}

const gallery = id => S.shares.find(g => g.id === id);

// A person's page: a gallery that follows someone's name tag. It lives on their name under People
// (hover for the link, their usual view shows its controls), not as a separate gallery in Shared.
const isPersonTag = t => S.people.has(t) && !['family', 'people', 'me'].includes(t);
const personOf = g => g.source && g.source.kind === 'tag' && isPersonTag(g.source.key) ? g.source.key : null;
const personGallery = t => S.shares.find(g => personOf(g) === t);
const niceName = t => t.split(' ').map(w => w.slice(0, 1).toUpperCase() + w.slice(1)).join(' ');
const showGallery = g => setView(personOf(g) ? { kind: 'tag', key: personOf(g) } : { kind: 'share', key: g.id });
const ownerUrl = g => g.url + '#me';   // opening it from here marks this browser as yours, so your picks come back as you

function inShare(p, g) {
  if (g._removed.has(p.id)) return false;
  if (g._added.has(p.id)) return true;
  const src = g.source;
  if (!src) return false;
  const ok = src.kind === 'album' ? inAlbum(p, src.key) : (p.tags.includes(src.key) || inGroup(p, src.key, new Set()));
  return ok && p.rating >= Math.max(g.minRating || 0, 0);
}
const shareIds = g => S.photos.filter(p => inShare(p, g)).map(p => p.id);
const sentTo = name => S.shares.filter(g => g.recipients.includes(name));

function picksOf(key) {
  const [id, name] = key.split('\t');
  return (S.sharePicks[id] || []).find(x => x.name === name);
}
function shareInView(p) {
  const v = S.view;
  if (v.kind === 'picks') { const x = picksOf(v.key); return !!x && x.ids.includes(p.id); }
  if (v.kind === 'share') { const g = gallery(v.key); return !!g && inShare(p, g); }
  if (v.kind === 'sentto') return sentTo(v.key).some(g => inShare(p, g));
  return true;
}
function shareTitle() {
  const v = S.view;
  if (v.kind === 'share') return gallery(v.key)?.title || 'Shared';
  if (v.kind === 'sentto') return 'Sent to ' + v.key;
  if (v.kind === 'picks') { const [id, name] = v.key.split('\t'); return `${name}’s picks in ${gallery(id)?.title || ''}`; }
  return '';
}
function shareViewGone() {
  const v = S.view;
  return (v.kind === 'share' && !gallery(v.key)) || (v.kind === 'sentto' && !sentTo(v.key).length) ||
    (v.kind === 'picks' && !gallery(v.key.split('\t')[0]));
}

// what friends see now vs what you'd see after Update
function shareChanges(g) {
  if (!g.online) return null;
  const now = shareIds(g), was = new Set(g.online.ids), nowSet = new Set(now);
  const added = now.filter(id => !was.has(id)).length;
  const gone = g.online.ids.filter(id => !nowSet.has(id) && S.byId.has(id)).length;
  const details = g.title !== g.online.title || g.note !== g.online.note ||
    JSON.stringify(g.names) !== JSON.stringify(g.online.names) || JSON.stringify(g.hidden) !== JSON.stringify(g.online.hidden) ||
    (g.picker || '') !== (g.online.picker || '');
  const edited = g.edited || 0;
  return { added, gone, details, edited, any: added || gone || details || edited };
}

function shareMenu(g) {
  const who = personOf(g), name = who && (g.picker || niceName(who));
  return [
    g.url ? { label: 'Copy link', action: () => copyShareLink(g) } : null,
    g.url ? { label: who ? `Open ${name}’s page` : 'Open in browser', action: () => window.open(ownerUrl(g), '_blank') } : null,
    { label: g.online ? 'Update online' : 'Put online and copy link', action: () => sharePublish(g.id) },
    { sep: true },
    { label: who ? 'Page settings…' : 'Settings…', action: () => openShareSettings(g) },
    { label: 'Sent to…', action: () => openShareSettings(g, 'to') },
    { sep: true },
    g.online ? { label: 'Take offline…', action: () => shareTakeDown(g) } : null,
    { label: who ? `Delete ${name}’s page…` : 'Delete gallery…', danger: true, action: () => shareDelete(g) },
  ].filter(Boolean);
}

/* ------------------------------------------------------------------ banner: the gallery's controls */

function shareBanner() {
  const v = S.view;
  if (v.kind === 'sentto') {
    const gs = sentTo(v.key);
    return [h('div', { class: 'note' }, `Everything you sent ${v.key}: `,
      gs.map((g, i) => [i ? ', ' : '', h('button', { class: 'link', onclick: () => showGallery(g) }, g.title)]))];
  }
  if (v.kind === 'picks') {
    const [id, name] = v.key.split('\t');
    return [h('div', { class: 'note' }, `The photos ${name} circled. `,
      h('button', { class: 'link', onclick: () => gallery(id) && showGallery(gallery(id)) }, `Back to ${gallery(id)?.title || 'the gallery'}`))];
  }
  const g = v.kind === 'share' ? gallery(v.key) : v.kind === 'tag' ? personGallery(v.key) : null;
  if (!g) return [];
  const who = personOf(g);
  if (g.online && !(g.id in S.sharePicks)) loadPicks(g.id);
  const pk = S.sharePicks[g.id] || [];
  const job = S.shareJob && S.shareJob.status === 'running' && (S.shareJob.id === g.id || !S.shareJob.id) ? S.shareJob : null;
  const n = S.list.length;
  const row = [];
  if (job) {
    const pct = job.total ? ` ${Math.min(job.done, job.total)} of ${job.total}` : '';
    row.push(h('span', { class: 'share-status busy' }, h('span', { class: 'spin' }), (job.message || 'Working…') + pct));
  } else if (!g.online) {
    row.push(h('span', { class: 'share-status' }, who ? `${g.picker || niceName(who)}’s page isn’t online yet.` : 'Not online yet.'),
      h('button', { class: 'btn primary small', disabled: !n || null, onclick: () => sharePublish(g.id) }, 'Put online and copy link'));
  } else {
    const ch = shareChanges(g);
    const bits = [];
    if (ch.added) bits.push(`${plural(ch.added, 'new photo')}`);
    if (ch.gone) bits.push(`${ch.gone} taken out`);
    if (ch.edited) bits.push(`changes to ${plural(ch.edited, 'photo')}`);
    if (ch.details && !bits.length) bits.push('new title, note or names');
    row.push(h('span', { class: 'share-status on' }, h('span', { class: 'share-dot' + (ch.any ? ' changed' : '') }),
      (who ? `${g.picker || niceName(who)}’s page · ` : '') +
      (ch.any ? `Online · ${bits.join(', ')} not online yet.` : `Online · updated ${dayLabel(g.online.at.slice(0, 10))}.`)));
    if (ch.any) row.push(h('button', { class: 'btn primary small', disabled: !n || null, onclick: () => sharePublish(g.id) }, 'Update link'));
    row.push(h('button', { class: 'btn small', onclick: () => copyShareLink(g) }, 'Copy link'),
      h('button', { class: 'btn small', onclick: () => window.open(ownerUrl(g), '_blank') }, 'Open'));
  }
  const src = g.source;
  const what = who
    ? [`Every photo tagged ${who}`, g.minRating > 0 ? ` with ${g.minRating === 4 ? topRating : starText(g.minRating) + ' or more'}` : '',
       g.added.length ? `, plus ${g.added.length} added` : '', g.removed.length ? `, minus ${g.removed.length} taken out` : '', '. ']
    : src
    ? [`Photos ${src.kind === 'album' ? 'in album' : 'tagged'} `, h('button', { class: 'link', onclick: () => setView({ kind: src.kind, key: src.key }) }, src.key),
       g.minRating > 0 ? ` with ${g.minRating === 4 ? topRating : starText(g.minRating) + ' or more'}` : '',
       g.added.length ? `, plus ${g.added.length} added` : '', g.removed.length ? `, minus ${g.removed.length} taken out` : '', '. ',
       'Press ', h('kbd', null, '⌫'), ` to take one out; it stays ${src.kind === 'album' ? 'in the album' : 'tagged'}. `]
    : ['Photos you picked. Press ', h('kbd', null, 'S'), ' on photos anywhere to add them, ', h('kbd', null, '⌫'), ' here to take them out. '];
  const to = g.recipients.length
    ? ['Sent to ', h('b', null, g.recipients.join(', ')), ' ', h('button', { class: 'link', onclick: () => openShareSettings(g, 'to') }, 'Edit')]
    : [h('button', { class: 'link', onclick: () => openShareSettings(g, 'to') }, 'Note who you sent it to')];
  const picksRow = g.online ? h('div', { class: 'note share-sub' },
    pk.length ? ['Circled by friends: ', pk.map((x, i) => [i ? ', ' : '', h('button', { class: 'link', onclick: () => setView({ kind: 'picks', key: g.id + '\t' + x.name }) }, `${x.name} (${x.ids.length})`)])]
      : 'Nobody has circled anything yet.',
    h('span', { class: 'sep' }, '·'), h('button', { class: 'link', onclick: () => loadPicks(g.id, true) }, 'Refresh')) : null;
  return [
    h('div', { class: 'note share-bar' }, ...row), picksRow,
    h('div', { class: 'note share-sub' }, h('span', null, ...what), h('span', { class: 'sep' }, '·'), h('span', null, ...to),
      h('span', { class: 'sep' }, '·'), h('button', { class: 'link', onclick: () => openShareSettings(g) }, who ? 'Page settings…' : 'Title, note and names…')),
  ];
}

/* ------------------------------------------------------------------ making and changing galleries */

async function shareAdd(id, ids) {
  if (!ids.length) return;
  const g = gallery(id);
  await api('/api/share/add', { id, ids });
  await loadState(true);
  toast(`Added ${plural(ids.length, 'photo')} to ${g ? g.title : 'the gallery'}`, isActive('share', id) ? {} : { action: 'Show', onAction: () => g && showGallery(g) });
}

async function shareRemove(ids) {
  const g = gallery(S.view.key);
  if (!g || !ids.length) return;
  await api('/api/share/remove', { id: g.id, ids });
  await loadState(true);
  toast(`Took ${plural(ids.length, 'photo')} out of ${g.title}`, {
    action: 'Undo', onAction: async () => { await api('/api/share/add', { id: g.id, ids }); await loadState(true); },
  });
}

async function shareCreate(body) {
  const r = await api('/api/share/create', body);
  await loadState(true);
  if (gallery(r.id)) showGallery(gallery(r.id));
  return r.id;
}

// S: put the selected photos in a gallery, new or existing
function sharePicker() {
  const ids = targets();
  if (!ids.length) return;
  picker({
    title: `Share ${ids.length > 1 ? plural(ids.length, 'photo') : 'this photo'} with friends`,
    placeholder: 'Gallery name, like “Lisbon with Ana”',
    items: () => S.shares.map(g => {
      const has = ids.filter(id => inShare(S.byId.get(id), g)).length;
      return { label: g.title, value: g.id, state: has === ids.length ? 'on' : has ? 'mixed' : '', hint: g.online ? 'online' : '' };
    }),
    create: q => `New gallery “${q}”`,
    note: 'Pick a gallery or type a name for a new one',
    onPick: async it => {
      if (it.isNew) await shareCreate({ title: it.value, ids });
      else await shareAdd(it.value, ids);
    },
  });
}

// an album or tag: a gallery that follows it, so photos you add there later show up too
async function shareSource(kind, key) {
  const g = S.shares.find(x => x.source && x.source.kind === kind && x.source.key === key);
  if (g) { showGallery(g); return; }
  if (kind === 'tag' && isPersonTag(key)) {    // their own page: picks come back under their name
    await shareCreate({ title: niceName(key), note: S.tagDesc[key] || '', source: { kind, key }, picker: niceName(key) });
    return;
  }
  await shareCreate({ title: key, note: (kind === 'album' ? S.albumDesc : S.tagDesc)[key] || '', source: { kind, key } });
}

async function shareUpdate(g, body) {
  await api('/api/share/update', { id: g.id, ...body });
  await loadState(true);
}

// people who appear in the gallery: anyone tagged by name
function sharePeople(g) {
  const n = new Map();
  for (const p of S.photos) if (inShare(p, g)) for (const t of p.tags) if (S.people.has(t) && !['family', 'people'].includes(t)) n.set(t, (n.get(t) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function openShareSettings(g, focus) {
  const title = h('input', { value: g.title, placeholder: 'Title', spellcheck: 'true' });
  const note = h('textarea', { rows: 3, placeholder: 'A few words for your friends (optional)', spellcheck: 'true' });
  note.value = g.note || '';
  let minRating = g.minRating || 0;
  const seg = h('div', { class: 'seg' });
  const paintSeg = () => put(seg, ...[0, 1, 2, 3, 4].map(r => h('button', {
    class: minRating === r ? 'on' : '', onclick: () => { minRating = r; paintSeg(); },
  }, r === 4 ? topRating : r ? starText(r) + '+' : 'All')));
  paintSeg();
  const names = { ...g.names }, hidden = new Set(g.hidden);
  const people = sharePeople(g);
  const nice = t => t.split(' ').map(w => w.slice(0, 1).toUpperCase() + w.slice(1)).join(' ');
  const peopleRows = people.map(([t, n]) => {
    const me = t === 'me';   // friends see your name, not "me"
    const show = h('input', { type: 'checkbox', checked: !hidden.has(t) || null, onchange: e => e.target.checked ? hidden.delete(t) : hidden.add(t) });
    const input = h('input', {
      value: names[t] || (me ? S.myName : nice(t)), placeholder: me ? 'Your name' : nice(t), spellcheck: 'false',
      oninput: e => { names[t] = e.target.value.trim(); },
    });
    return h('div', { class: 'share-person' }, h('label', { title: 'Show this person in the “photos of me” buttons' }, show), input, h('span', { class: 'muted' }, plural(n, 'photo')));
  });
  // asking friends their name when they pick, or not: a gallery for one person sends picks under their name
  const guess = g.picker || (g.recipients.length === 1 ? g.recipients[0] : nice(g.title.trim().split(/\s+/)[0] || ''));
  let forOne = !!g.picker;
  const pickerIn = h('input', { value: nice(guess), placeholder: 'Their name', spellcheck: 'false', class: 'share-picker-name' });
  const askSeg = h('div', { class: 'seg' });
  const askHint = h('p', { class: 'muted small' });
  const paintAsk = () => {
    put(askSeg, h('button', { class: forOne ? '' : 'on', onclick: () => { forOne = false; paintAsk(); } }, 'Ask their name'),
      h('button', { class: forOne ? 'on' : '', onclick: () => { forOne = true; paintAsk(); pickerIn.focus(); pickerIn.select(); } }, 'It’s for one person'));
    pickerIn.hidden = !forOne;
    askHint.textContent = forOne
      ? `Nobody’s asked: their picks come back under this name. If someone else opens the link, they can tap “Not ${pickerIn.value.trim() || 'them'}?” and give their own.`
      : 'The first time someone picks a photo, they’re asked their first name.';
  };
  pickerIn.addEventListener('input', paintAsk);
  paintAsk();
  const to = h('input', { value: g.recipients.join(', '), placeholder: 'Names, separated by commas', spellcheck: 'false' });
  const known = [...new Set([...S.shares.flatMap(x => x.recipients), ...S.people])].filter(x => !['family', 'people'].includes(x)).sort((a, b) => a.localeCompare(b));
  const addTo = n => {
    const cur = to.value.split(',').map(s => s.trim()).filter(Boolean);
    if (!cur.includes(n)) to.value = [...cur, n].join(', ');
  };
  const save = async () => {
    await shareUpdate(g, {
      title: title.value.trim() || g.title, note: note.value.trim(), minRating,
      names, hidden: [...hidden], picker: forOne ? pickerIn.value.trim() : '', recipients: to.value.split(',').map(s => s.trim()).filter(Boolean),
    });
    closeModal();
  };
  openModal(h('div', { class: 'dialog wide tall share-settings' },
    h('h2', null, 'Gallery settings'),
    h('div', { class: 'field' }, h('label', null, 'Title'), title),
    h('div', { class: 'field' }, h('label', null, 'Note'), note),
    g.source ? h('div', { class: 'field' }, h('label', null, `Which photos from ${g.source.kind === 'album' ? 'album' : 'tag'} “${g.source.key}”`), seg) : null,
    people.length ? h('div', { class: 'field' }, h('label', null, 'People friends can filter by'),
      h('p', { class: 'muted small' }, 'Friends tap a name to see just the photos that person is in. Change how a name shows, or untick to leave someone out.'),
      peopleRows) : null,
    h('div', { class: 'field' }, h('label', null, 'When someone picks photos'), askSeg, pickerIn,
      askHint),
    h('div', { class: 'field' }, h('label', null, 'Sent to (just for you)'), to,
      known.length ? h('div', { class: 'chips share-known' }, known.slice(0, 30).map(n => h('button', { class: 'chip', onclick: () => addTo(n) }, '+ ' + n))) : null),
    h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary', onclick: save }, 'Save'))),
  e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { save(); return true; }
    return false;
  });
  for (const el of [title, to, ...$$('input', $('#overlay'))]) {
    el.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter' && el.type !== 'checkbox') { e.preventDefault(); save(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeModal(); }
    });
  }
  note.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); closeModal(); } });
  (focus === 'to' ? to : title).focus();
}

async function shareDelete(g) {
  const ok = await confirmBox({
    title: `Delete “${g.title}”?`,
    body: g.online ? 'The link stops working for everyone you sent it to. Your photos stay where they are.' : 'Your photos stay where they are.',
    ok: 'Delete', danger: true,
  });
  if (!ok) return;
  await api('/api/share/delete', { id: g.id });
  if (g.online) { S.shareJob = { status: 'running', message: 'Taking it offline…' }; pollShareJob(); }
  await loadState(true);
}

async function shareTakeDown(g) {
  const ok = await confirmBox({
    title: `Take “${g.title}” offline?`,
    body: 'The link stops working. The gallery stays here, and putting it online again brings the same link back.',
    ok: 'Take offline', danger: true,
  });
  if (!ok) return;
  await api('/api/share/takedown', { id: g.id });
  S.shareJob = { status: 'running', message: 'Taking it offline…' };
  pollShareJob();
  await loadState(true);
}

/* ------------------------------------------------------------------ putting it online */

async function copyShareLink(g) {
  if (!g.url) return;
  await api('/api/share/copy', { id: g.id });
  toast('Link copied. Paste it in your group chat.');
}

async function sharePublish(id) {
  try { await api('/api/share/publish', { id }); } catch { return; }
  S.shareJob = { status: 'running', id, message: 'Starting…' };
  renderBanner();
  pollShareJob();
}

async function sharePublishAll(ids) {
  try { await api('/api/share/publish_all', { ids }); } catch { return; }
  S.shareJob = { status: 'running', message: `Updating ${ids.length} links…` };
  renderBanner(); renderSidebar();
  pollShareJob();
}

let shareTimer = null;
function pollShareJob() {
  clearTimeout(shareTimer);
  shareTimer = setTimeout(async () => {
    let j;
    try { j = await api('/api/share/job'); } catch { shareTimer = null; return; }
    S.shareJob = j;
    if (j.status === 'running') { if (S.view.kind === 'share') renderBanner(); pollShareJob(); return; }
    shareTimer = null;
    await loadState(true);
    if (j.status === 'done') {
      const g = j.id && gallery(j.id);
      if (g && g.url) { await api('/api/share/copy', { id: g.id }); toast(`“${g.title}” is online. Link copied.`, { action: 'Open', onAction: () => window.open(ownerUrl(g), '_blank') }); }
      else if (j.many && j.many.length) toast(`${plural(j.many.length, 'link')} updated. Same links as before.`);
      else toast('Done');
    } else if (j.status === 'error') {
      if (j.need) openCloudSetup(() => j.id ? sharePublish(j.id) : api('/api/share/sync').then(pollShareJob));
      else toast(j.message || 'Couldn’t put it online', { error: true });
    }
    renderBanner();
  }, 700);
}

// one time: a free Cloudflare account, signed in, and the name links start with
async function openCloudSetup(then) {
  const body = h('div', { class: 'cloud-body' }, h('p', { class: 'muted' }, 'Checking…'));
  openModal(h('div', { class: 'dialog cloud' }, h('h2', null, 'Put galleries online'), body));
  let timer = null;
  const prev = S.modal.onClose;
  S.modal.onClose = () => { clearTimeout(timer); prev && prev(); };
  const step = async () => {
    let st;
    try { st = await api('/api/share/cloud'); } catch { return; }
    if (!$('.dialog.cloud')) return;
    if (!st.loggedIn) {
      const busy = st.login.status === 'running';
      put(body,
        h('p', null, 'Lightbox keeps your galleries on Cloudflare, free. Friends just open the link; they don’t need an account. This is a one-time setup.'),
        h('ol', { class: 'cloud-steps' },
          h('li', null, 'No Cloudflare account yet? ', h('a', { href: 'https://dash.cloudflare.com/sign-up', target: '_blank', class: 'link' }, 'Make a free one'),
            h('span', { class: 'muted' }, ' (email and password, no card needed). Then come back here.')),
          h('li', null, 'Sign in, then click ', h('b', null, 'Allow'), ' on the Cloudflare page that opens.',
            h('div', { class: 'cloud-act' },
              h('button', { class: 'btn primary', disabled: busy || null, onclick: async () => { await api('/api/share/login'); step(); } }, busy ? 'Waiting for you in the browser…' : 'Sign in to Cloudflare'),
              st.login.status === 'error' ? h('span', { class: 'err' }, st.login.message) : busy ? h('span', { class: 'muted' }, st.login.message) : null))));
      timer = setTimeout(step, busy ? 2500 : 5000);
      return;
    }
    if (!st.subdomain) {
      const input = h('input', { value: 'photos-' + Math.random().toString(36).slice(2, 6), spellcheck: 'false', autocomplete: 'off' });
      const preview = h('code', null);
      const err = h('span', { class: 'err' });
      const show = () => { preview.textContent = `https://lightbox-share.${input.value.trim().toLowerCase() || '…'}.workers.dev/g/…`; };
      input.addEventListener('input', show);
      show();
      const save = async () => {
        err.textContent = '';
        try { await api('/api/share/subdomain', { name: input.value }); } catch (e) { err.textContent = e.message; return; }
        step();
      };
      input.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') save(); });
      put(body,
        h('p', null, `Signed in${st.account ? ' as ' + st.account : ''}. Last step: pick the word your links start with. Friends will see it in the address, so keep it neutral.`),
        input, h('p', { class: 'muted small' }, 'Links will look like ', preview),
        h('div', { class: 'actions' }, err, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary', onclick: save }, 'Save')));
      input.focus(); input.select();
      return;
    }
    closeModal();
    then && then();
  };
  step();
}

async function loadPicks(id, fresh) {
  S.sharePicks[id] = S.sharePicks[id] || [];
  try {
    const r = await api('/api/share/picks', { id, fresh: !!fresh });
    S.sharePicks[id] = r.picks || [];
  } catch { return; }
  renderBanner(); renderInfo();
  if (S.view.kind === 'picks') recompute();
  if (fresh) toast('Picks updated');
}

/* ------------------------------------------------------------------ info panel */

function shareField(p) {
  const gs = S.shares.filter(g => inShare(p, g));
  if (!gs.length) return null;
  const by = gs.flatMap(g => (S.sharePicks[g.id] || []).filter(x => x.ids.includes(p.id)).map(x => x.name));
  return h('div', { class: 'field' }, h('label', null, 'Shared in'), by.length ? h('p', { class: 'muted small' }, 'Circled by ' + [...new Set(by)].join(', ')) : null, h('div', { class: 'chips' },
    gs.map(g => h('span', { class: 'chip share', title: g.recipients.length ? 'Sent to ' + g.recipients.join(', ') : g.title },
      h('span', { class: 'clk', onclick: () => showGallery(g) }, g.title + (g.recipients.length ? ` → ${g.recipients.join(', ')}` : ''))))));
}
