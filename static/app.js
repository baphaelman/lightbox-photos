'use strict';

/* ------------------------------------------------------------------ helpers */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
function put(el, ...kids) { el.replaceChildren(...kids.flat().filter(k => k != null && k !== false)); }
const store = {
  get(k, d) { try { const v = localStorage.getItem('lb.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('lb.' + k, JSON.stringify(v)); } catch {} },
};
// stacks were removed 2026-12-15: drop what they kept in the browser
try { localStorage.removeItem('lb.sigs'); localStorage.removeItem('lb.stacks'); } catch {}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const starText = n => (n > 0 ? '★'.repeat(n) : '');
const ratings = [1, 2, 3, 4];
const topRating = 'Hard as shit';
const ratingLabel = r => r === 4 ? topRating : `${r} star${r === 1 ? '' : 's'}`;
// the top rating is a label of its own, never four stars
const ratingText = r => r === 4 ? topRating : starText(r);
const hardLabel = () => h('span', { class: 'hard' }, topRating);
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const isMac = /Mac/.test(navigator.platform);
const folderLabel = f => (f ? f.split('/').join(' / ') : 'pics');
const thumbUrl = p => `/thumb/${p.id}?k=${p.tk}`;
const previewUrl = p => `/preview/${p.id}?k=${p.tk}`;
const fullUrl = p => `/full/${p.id}?k=${p.tk}`;

/* ------------------------------------------------------------------ state */

const S = {
  faces: null,
  photos: [], byId: new Map(), idx: new Map(), folders: [''], albums: [], gen: 0, root: '',
  view: store.get('view', { kind: 'all', key: '' }),
  minRating: store.get('minRating', 0), tagFilter: [], tagExclude: [], search: '',
  knownTags: [], tagGroups: {}, tagCategories: [], teach: null, check: null,
  explore: new Set(), people: new Set(), visualPending: false, rotation: 0, returnView: null,
  albumParent: {}, albumKids: new Map(), albumDesc: {}, tagDesc: {}, section: null,
  manual: new Map(Object.entries(store.get('sideOpen', {}))),  // carets you clicked ('f:2025' → open); kept until you click again
  albumDrafts: {}, albumUsed: {}, albumScreen: {},
  sort: store.get('order', 'folder-rev'),
  list: [], pos: new Map(), tiles: new Map(),
  sel: new Set(), selBase: new Set(), focus: null, anchor: null, focusIdx: 0,
  loupe: false, mode: null,
  info: store.get('info', true), tile: store.get('tile', 180),
  autoAdvance: store.get('autoAdvance', false),
  pending: 0, canUndo: null, migration: false, modal: null, rot: null,
  keep: new Set(), // photos that stay in "Not looked at yet" until you leave it, so nothing jumps
};

async function api(path, body) {
  let r, j;
  try {
    r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Lightbox': '1' },
      body: JSON.stringify(body || {}),
    });
    j = await r.json();
  } catch (e) {
    toast("Can't reach Lightbox. Is it still running?", { error: true });
    throw e;
  }
  if (!r.ok || j.error) {
    toast(j.error || 'Something went wrong', { error: true });
    throw new Error(j.error);
  }
  return j;
}

async function loadState(force) {
  const r = await fetch('/api/state' + (force ? '' : '?gen=' + S.gen));
  const j = await r.json();
  S.visualPending = !!j.visualPending;
  if (S.visualPending) pollPending();
  if (j.unchanged) {
    S.pending = j.pending; S.canUndo = j.canUndo; S.backup = j.backup || null;
    renderStatus();
    return false;
  }
  applyState(j);
  return true;
}

let pollTimer = null;
function pollPending() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    try { await loadState(); } catch {}
    if (S.pending > 0) pollPending();
  }, S.pending ? 600 : 2000);
}

function applyState(j) {
  S.backup = j.backup || null;
  S.photos = j.photos;
  S.byId = new Map(j.photos.map(p => [p.id, p]));
  S.idx = new Map(j.photos.map((p, i) => [p.id, i]));
  S.folders = j.folders; S.albums = j.albums; S.knownTags = j.knownTags || []; S.tagGroups = j.tagGroups || {}; S.tagCategories = j.tagCategories || []; S.teach = j.teach || null;
  const category = name => new Set(S.tagCategories.find(c => c.name === name)?.tags || []);
  S.explore = new Set([...category('Explore'), ...category('Series')]);
  S.places = category('Places');
  S.currentLocation = j.currentLocation || '';
  S.lastImport = j.lastImport || [];
  S.people = category('People');
  S.shootNeighbors = shootNeighbors(S.photos);
  S.albumParent = j.albumParent || {}; S.albumDesc = j.albumDesc || {}; S.tagDesc = j.tagDesc || {};
  S.albumDrafts = j.albumDrafts || {}; S.albumUsed = j.albumUsed || {};
  S.albumScreen = Object.fromEntries(Object.entries(j.albumScreen || {}).map(([a, ids]) => [a, new Set(ids)]));
  S.albumKids = new Map();
  for (const a of S.albums) {
    const par = S.albumParent[a];
    if (par && S.albums.includes(par)) { if (!S.albumKids.has(par)) S.albumKids.set(par, []); S.albumKids.get(par).push(a); }
  }
  S.facesWaiting = j.facesWaiting || 0; S.gen = j.gen; S.root = j.root;
  sharesFromState(j);
  phoneFromState(j);
  S.pending = j.pending; S.canUndo = j.canUndo; S.migration = j.migration; S.testing = j.testing;
  for (const id of [...S.sel]) if (!S.byId.has(id)) S.sel.delete(id);
  if (S.landing) {   // opening Lightbox lands on the newest month
    S.landing = false;
    const f = newestMonth();
    if (f) { S.view = { kind: 'folder', key: f }; store.set('view', S.view); }
  }
  const v = S.view;
  if ((v.kind === 'folder' && !S.folders.includes(v.key)) || ((v.kind === 'album' || v.kind === 'screen') && !S.albums.includes(v.key)) ||
      (v.kind === 'tag' && !S.knownTags.includes(v.key) && !S.tagGroups[v.key] && !S.photos.some(p => hasTag(p, v.key))) ||
      shareViewGone())
    S.view = { kind: 'all', key: '' };
  recompute();
}

// "2026/december" style folders: the newest one that has photos
// a place, or a place inside a place (brooklyn in new york)
function isPlaceTag(t) {
  for (let x = t, n = 0; x && n < 20; x = groupOf(x), n++) if (S.places.has(x)) return true;
  return false;
}

function newestMonth() {
  let best = null, bestK = -1;
  for (const f of S.folders) {
    const m = /^(\d{4})\/([a-z]+)$/i.exec(f || '');
    const mi = m ? monthNames.indexOf(m[2].toLowerCase()) : -1;
    if (mi < 0) continue;
    const k = +m[1] * 12 + mi;
    if (k > bestK && S.photos.some(p => p.folder === f || p.folder.startsWith(f + '/'))) { bestK = k; best = f; }
  }
  return best;
}

function updatePhotos(ps) {
  let reflow = false;
  for (const p of ps) {
    if (['unrated', 'suggest', 'noplace', 'twoplaces', 'screen'].includes(S.view.kind) && S.pos.has(p.id)) S.keep.add(p.id);
    const old = S.byId.get(p.id);
    const wasIn = old ? inView(old) : false;
    S.byId.set(p.id, p);
    const i = S.idx.get(p.id);
    if (i != null) S.photos[i] = p;
    if (inView(p) !== wasIn) reflow = true;
  }
  if (reflow || S.view.kind === 'rediscover' || S.view.kind === 'nearby') recompute();
  else {
    for (const p of ps) paintTile(p.id);
    renderInfo(); renderStatus(); renderTop();
    if (S.loupe) renderLoupe();
    renderSidebar();
  }
  if (S.compare) renderCompare();
}

/* ------------------------------------------------------------------ filtering */

// Prefer the folder year when the camera and folder agree on the month.
const monthNames = Array.from({ length: 12 }, (_, i) =>
  new Date(2000, i, 1).toLocaleString('en', { month: 'long' }).toLowerCase());
function photoDay(p) {
  if (!p.date) return '';
  const day = p.date.slice(0, 10);
  const [year, month] = (p.month || '').split('/');
  return month && month.toLowerCase() === monthNames[+day.slice(5, 7) - 1] ? year + day.slice(4) : day;
}

function matchesSearch(p) {
  const groups = Object.keys(S.tagGroups).filter(g => hasTag(p, g));
  const suggested = p.sugg.filter(t => !S.people.has(t));
  const words = [...p.tags, ...groups, ...albumsWithParents(p), ...suggested, ...(p.visual || [])];
  if (words.includes('skyline')) words.push('skylines');
  if (words.includes('architecture')) words.push('buildings');
  if (words.includes('sf')) words.push('san francisco');
  if (words.includes('pool')) words.push('pool halls', 'billiards');
  if (p.rating === 4) words.push('hard as shit');
  const day = photoDay(p);
  const month = day && monthNames[+day.slice(5, 7) - 1];
  const hay = [p.rel, p.camera, day, month, month?.slice(0, 3), ...words].join(' ').toLowerCase();
  return S.search.toLowerCase().split(/\s+/).every(w => {
    // Short names and tags like “me” or “art” shouldn't match “camera” or “bart”.
    if (w.length <= 3 && /^[a-z]+$/.test(w)) return hay.split(/[^a-z]+/).includes(w);
    return hay.includes(w) || (w.endsWith('s') && words.includes(w.slice(0, -1)));
  });
}

function inView(p) {
  const v = S.view;
  switch (v.kind) {
    case 'unrated': if (p.seen && !S.keep.has(p.id)) return false; break;
    case 'rejected': if (p.rating !== -1) return false; break;
    case 'suggest': if (!p.sugg.length && !S.keep.has(p.id)) return false; break;
    case 'nearby': if (!nearbyNames(p).length) return false; break;
    case 'folder': if (v.key && p.folder !== v.key && !p.folder.startsWith(v.key + '/')) return false; break;
    case 'album': if (!inAlbum(p, v.key)) return false; break;
    case 'screen': if (!screenBatch().has(p.id)) return false; break;
    case 'share': case 'sentto': case 'picks': if (!shareInView(p)) return false; break;
    case 'tag': if (!hasTag(p, v.key)) return false; break;
    case 'noplace': if (p.tags.some(t => S.places.has(t)) && !S.keep.has(p.id)) return false; break;
    case 'twoplaces': if (p.tags.filter(t => S.places.has(t)).length < 2 && !S.keep.has(p.id)) return false; break;
    case 'day': if (photoDay(p) !== v.key) return false; break;
    case 'batch': if (!S.lastImport.includes(p.id)) return false; break;
    case 'rediscover': if (p.rating < 2) return false; break;
  }
  if (S.minRating > 0 && p.rating < S.minRating) return false;
  for (const t of S.tagFilter) if (!hasTag(p, t)) return false;
  for (const t of S.tagExclude) if (hasTag(p, t)) return false;
  if (S.search && !matchesSearch(p)) return false;
  return true;
}

/* albums can sit inside other albums (posts inside Instagram, projects inside Projects).
   An album shows its own photos plus everything in the albums inside it; files only record
   the albums a photo was put in directly. */
function albumFamily(a) {
  const out = new Set(), todo = [a];
  while (todo.length) {
    const x = todo.pop();
    if (out.has(x)) continue;
    out.add(x);
    todo.push(...(S.albumKids.get(x) || []));
  }
  return out;
}
function albumParentOf(a) {
  const par = S.albumParent[a];
  return par && S.albums.includes(par) ? par : null;
}
// the albums a photo is in, counting the albums those sit inside
function albumsWithParents(p) {
  const out = new Set();
  for (let a of p.albums) while (a && !out.has(a)) { out.add(a); a = albumParentOf(a); }
  return out;
}
function inAlbum(p, a) { return albumsWithParents(p).has(a); }
// post drafts: an album like Instagram holds drafts; a used draft moves into its "posted" album
function holdsDrafts(a) { return a in S.albumDrafts; }
function isPostedBin(a) { const par = albumParentOf(a); return !!par && S.albumDrafts[par] === a; }
function isDraft(a) { const par = albumParentOf(a); return !!par && holdsDrafts(par) && S.albumDrafts[par] !== a; }
function isUsedPost(a) { const par = albumParentOf(a); return !!par && isPostedBin(par); }

/* screening: each album remembers the new photos it hasn't looked at yet. "Screen new photos"
   shows just those, oldest first; pick what belongs, and Done crosses the rest off for that album. */
function toScreen(a) { return S.albumScreen[a] || new Set(); }
function screenCount(a) { return isPostedBin(a) || isUsedPost(a) ? 0 : toScreen(a).size; }
function startScreening(a) { S.screenBatch = null; S.screenPage = 1; setView({ kind: 'screen', key: a }); }
/* they come a page at a time: about 50, oldest first, finishing the day the page ends on.
   The page stays put while you work on it, even as photos go into the album. */
const BATCH = 50, BATCH_MAX = 75;
function screenBatch() {
  if (S.screenBatch) return S.screenBatch;
  const ps = [...toScreen(S.view.key)].map(id => S.byId.get(id)).filter(Boolean)
    .sort((a, b) => (a.date || '9').localeCompare(b.date || '9') || a.sort - b.sort);
  let n = Math.min(BATCH, ps.length);
  const day = n && photoDay(ps[n - 1]);
  while (n < ps.length && n < BATCH_MAX && day && photoDay(ps[n]) === day) n++;
  const b = new Set(ps.slice(0, n).map(p => p.id));
  if (b.size) S.screenBatch = b;  // not before the photos have loaded
  return b;
}
// what's left after this page
function screenAfter(a) { const b = screenBatch(); return [...toScreen(a)].filter(id => !b.has(id)).length; }
async function markScreened(a, ids, next) {
  if (!ids.length) return;
  await api('/api/album/screened', { name: a, ids });
  if (next) { S.screenBatch = null; S.screenPage = (S.screenPage || 1) + 1; }
  await loadState(true);
  const left = screenCount(a);
  if (next && left) { setView({ kind: 'screen', key: a }); toast(`${plural(ids.length, 'photo')} screened. Next page.`, { action: 'Undo', onAction: undo }); }
  else if (next) { setView({ kind: 'album', key: a }); toast(`${a} is up to date.`, { action: 'Undo', onAction: undo }); }
  else toast(`${plural(ids.length, 'photo')} screened for ${a}.`, { action: 'Undo', onAction: undo });
}
function nextScreenPage() { if (S.view.kind === 'screen') markScreened(S.view.key, [...screenBatch()], true); }
function screenedUpToHere() {
  const v = S.view;
  if (v.kind !== 'screen' || S.focus == null) return;
  const ids = S.list.slice(0, S.pos.get(S.focus) + 1);
  for (const id of ids) S.screenBatch?.delete(id);
  markScreened(v.key, ids, false);
}
// in screening, A puts the selected photos straight into the album (or takes them out again)
function screenAdd() {
  const ids = targets();
  const a = S.view.key;
  if (!ids.length) return;
  const all = ids.every(id => S.byId.get(id).albums.includes(a));
  meta(all ? 'removeAlbum' : 'addAlbum', { album: a }, ids).then(() =>
    toast(all ? `Taken out of ${a}` : `Added to ${a}`, { action: 'Undo', onAction: undo }));
}
function nextPageButton(a, ps, after) {
  const added = ps.filter(p => p.albums.length && inAlbum(p, a)).length;
  return h('button', { class: 'btn small primary', onclick: nextScreenPage, title: 'Shift+Return' },
    (added ? `${added} added · ` : '') + (after ? `Next page (${after.toLocaleString()} left) →` : 'Done, all caught up'));
}
function albumKey() { return S.view.kind === 'screen' ? screenAdd() : albumPicker(); }
const dayLabel = d => new Date(d + 'T12:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
// albums in the go box's order: albums holding other albums first, then the rest, each followed by what's inside it
function albumTree() {
  const out = [];
  const byKids = (a, b) => (isPostedBin(a) - isPostedBin(b))
    || (S.albumUsed[b] || '').localeCompare(S.albumUsed[a] || '')
    || (S.albumKids.has(b) - S.albumKids.has(a)) || a.localeCompare(b, undefined, { sensitivity: 'base' });
  const walk = (list, depth) => {
    for (const a of [...list].sort(byKids)) {
      out.push([a, depth]);
      walk(S.albumKids.get(a) || [], depth + 1);
    }
  };
  walk(S.albums.filter(a => !albumParentOf(a)), 0);
  return out;
}
// in an album that holds other albums, the grid is split into one section per album inside it
function albumSections() {
  const v = S.view;
  if (v.kind !== 'album' || S.sort === 'date' || !S.albumKids.has(v.key)) return null;
  const kids = albumTree().filter(([a]) => albumParentOf(a) === v.key).map(([a]) => a);
  const fams = kids.map(k => [k, albumFamily(k)]);
  const order = [...kids.filter(k => !isPostedBin(k)), '', ...kids.filter(k => isPostedBin(k))];
  const key = new Map(), rank = new Map(order.map((k, i) => [k, i]));
  for (const p of S.photos) {
    const f = fams.find(([, fam]) => p.albums.some(a => fam.has(a)));
    key.set(p.id, f ? f[0] : '');
  }
  return { key, rank, parent: v.key };
}

function sortList(list) {
  if (S.view.kind === 'batch') {
    const rank = new Map(S.lastImport.map((id, i) => [id, i]));
    return list.sort((a, b) => rank.get(a.id) - rank.get(b.id));
  }
  if (S.view.kind === 'rediscover') return rediscover(list);
  if (S.view.kind === 'day' || S.view.kind === 'screen') return list.sort((a, b) => (a.date || '9').localeCompare(b.date || '9') || a.sort - b.sort);
  if (S.section) {
    const { key, rank } = S.section;
    const r = p => rank.get(key.get(p.id));
    const inner = S.sort === 'folder-rev' ? newestFirst : S.sort === 'date' ? byDateNewest : (a, b) => a.sort - b.sort;
    return list.sort((a, b) => r(a) - r(b) || inner(a, b));
  }
  if (S.sort === 'date') list.sort(byDateNewest);
  else if (S.sort === 'folder-rev') list.sort(newestFirst);
  else list.sort((a, b) => a.sort - b.sort);
  return list;
}

// Cycle through days first, then through the favorites on each day.
function rediscover(list) {
  const days = new Map();
  for (const p of list) {
    const key = photoDay(p) || p.folder;
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(p);
  }
  // Keep a stable mix of months instead of walking through one trip at a time.
  const rank = key => [...key].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261);
  const buckets = [...days.keys()].sort((a, b) => rank(a) - rank(b)).map(key => days.get(key));
  const size = Math.min(12, buckets.length);
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000;
  const start = (today + S.rotation) * size;
  return Array.from({ length: size }, (_, i) => {
    const day = buckets[(start + i) % buckets.length];
    return day[Math.floor((start + i) / buckets.length) % day.length];
  });
}
// newest first: newest month on top and the newest photo first inside it; the undated "other" folder stays at the bottom
const folderRank = new Map();
function groupRank(p) { return folderRank.get(p.folder) ?? 0; }
const undated = p => p.folder === 'other' || p.folder.startsWith('other/');
function newestFirst(a, b) { return undated(a) - undated(b) || groupRank(b) - groupRank(a) || b.sort - a.sort; }
// by date taken, newest first; photos with no date last
function byDateNewest(a, b) { return !a.date - !b.date || (b.date || '').localeCompare(a.date || '') || b.sort - a.sort; }

function groupKey(p) {
  if (S.view.kind === 'rediscover' || S.view.kind === 'day') return '';
  if (S.section) return 'album:' + S.section.key.get(p.id);
  if (S.sort === 'date') return p.date ? p.date.slice(0, 7) : 'no date';
  return p.folder;
}
function groupLabel(k) {
  if (S.section && k.startsWith('album:')) {
    const a = k.slice(6);
    if (!a) return `Only in ${S.section.parent}`;
    return S.albumUsed[a] ? `${a} · used ${dayLabel(S.albumUsed[a])}` : a;
  }
  if (S.sort === 'date') {
    if (k === 'no date') return 'No date';
    const [y, m] = k.split('-');
    return new Date(+y, +m - 1, 1).toLocaleString(undefined, { month: 'long', year: 'numeric' });
  }
  return folderLabel(k);
}

function recompute() {
  remember();   // a new look is a step back and forward can walk
  const prev = S.focus != null && S.pos.has(S.focus) ? S.pos.get(S.focus) : S.focusIdx;
  folderRank.clear();
  S.folders.forEach((f, i) => folderRank.set(f, i));
  S.section = albumSections();
  const list = sortList(S.photos.filter(inView));
  S.list = list.map(p => p.id);
  S.pos = new Map(S.list.map((id, i) => [id, i]));
  if (!S.focus || !S.pos.has(S.focus)) {
    const i = Math.min(prev || 0, S.list.length - 1);
    S.focus = i >= 0 ? S.list[i] : null;
    if (S.focus && S.sel.size <= 1) { S.sel = new Set([S.focus]); S.selBase = new Set(); S.anchor = S.focus; }
  }
  for (const id of [...S.sel]) if (!S.pos.has(id)) S.sel.delete(id);
  S.focusIdx = S.focus ? S.pos.get(S.focus) : 0;
  renderGrid(); renderTop(); renderBanner(); renderInfo(); renderStatus();
  if (S.loupe) renderLoupe();
  renderSidebar();
}

function clearFilters(what) {
  if (what !== 'filters') S.search = '';
  if (what !== 'search') { S.minRating = 0; store.set('minRating', 0); S.tagFilter = []; S.tagExclude = []; }
  recompute();
}

function setView(v) {
  if (v.kind !== 'day') S.returnView = null;
  HIST.focus.set(HIST.idx, S.focus);   // back returns to the photo you were on
  // where you were lately, for the go box (⌘K)
  const passing = x => x.kind !== 'day' && x.kind !== 'picks';
  S.recent = [v, S.view, ...S.recent].filter(passing)
    .filter((x, i, all) => all.findIndex(y => viewId(y) === viewId(x)) === i).slice(0, 12).map(x => ({ kind: x.kind, key: x.key }));
  store.set('recent', S.recent);
  S.view = v; store.set('view', v);
  S.keep.clear();
  S.sel.clear(); S.selBase = new Set(); S.focus = null; S.focusIdx = 0; S.anchor = null;
  if (S.loupe) closeLoupe();
  recompute();
  $('#grid').scrollTop = 0;
}

// ?photo=<id> links: that photo's month, standing on it
function showPhoto(id) {
  const p = S.byId.get(id);
  if (!p) return toast('That photo isn’t in the library any more');
  setView({ kind: 'folder', key: p.folder });
  if (!S.pos.has(id)) clearFilters();
  setFocus(id);
  requestAnimationFrame(scrollToFocus);
}

function showDay(p) {
  S.returnView = { view: S.view, minRating: S.minRating, tagFilter: S.tagFilter, tagExclude: S.tagExclude, search: S.search, id: p.id };
  S.minRating = 0; S.tagFilter = []; S.tagExclude = []; S.search = '';
  setView({ kind: 'day', key: photoDay(p) });
  setFocus(p.id);
}

function backFromDay() {
  const { view, id, ...filters } = S.returnView;
  Object.assign(S, filters);
  setView(view);
  if (S.pos.has(id)) setFocus(id);
}

/* ------------------------------------------------------------------ counting and tags */

function counts() {
  const c = { folder: new Map(), album: new Map(), tag: new Map(), unrated: 0, rejected: 0 };
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  for (const p of S.photos) {
    const parts = p.folder ? p.folder.split('/') : [];
    for (let i = 1; i <= parts.length; i++) bump(c.folder, parts.slice(0, i).join('/'));
    for (const a of albumsWithParents(p)) bump(c.album, a);
    for (const t of p.tags) bump(c.tag, t);
    if (!p.seen) c.unrated++;
    if (p.rating === -1) c.rejected++;
  }
  return c;
}

// a group tag (like nature) also covers photos tagged with any of its members (forest, water…)
function hasTag(p, t) {
  if (p.tags.includes(t)) return true;
  // people covers every photo with someone in it; the tag itself is only for photos with nobody named
  if (t === 'people' && p.tags.some(x => x !== 'people' && S.people.has(x))) return true;
  if (S.explore.has(t) && (p.visual?.includes(t) || p.sugg.includes(t))) return true;
  if (S.view.kind === 'suggest' && p.sugg.includes(t)) return true;  // in the review view, suggestions count
  return inGroup(p, t, new Set());
}
// groups can hold groups (USA > New York > Brooklyn)
function inGroup(p, t, seen) {
  if (seen.has(t)) return false;
  seen.add(t);
  return (S.tagGroups[t] || []).some(m => p.tags.includes(m) || inGroup(p, m, seen));
}
function tagsInside(t, out = new Set()) {
  for (const m of S.tagGroups[t] || []) if (!out.has(m)) { out.add(m); tagsInside(m, out); }
  return out;
}
function groupOf(t) {
  for (const [g, ms] of Object.entries(S.tagGroups)) if (ms.includes(t)) return g;
  return null;
}

// tags in use, most used first: [tag, number of photos carrying it]
function allTags() {
  const m = new Map();
  for (const p of S.photos) for (const t of p.tags) m.set(t, (m.get(t) || 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// tags in use plus the suggested ones nobody has used yet (count 0)
function tagSuggestions() {
  const used = allTags();
  const have = new Set(used.map(([t]) => t.toLowerCase()));
  const extra = [...S.knownTags, ...Object.keys(S.tagGroups)]
    .filter(t => !have.has(t.toLowerCase()) && have.add(t.toLowerCase()))
    .sort((a, b) => a.localeCompare(b));
  return [...used, ...extra.map(t => [t, 0])];
}

// everything you can filter by, groups counted with their members
function filterTags() {
  const names = new Set([...allTags().map(([t]) => t), ...S.explore, ...Object.keys(S.tagGroups)]);
  if (S.view.kind === 'suggest') for (const p of S.photos) for (const t of p.sugg) names.add(t);
  return [...names].map(t => [t, S.photos.filter(p => hasTag(p, t)).length])
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function isActive(kind, key = '') { return S.view.kind === kind && S.view.key === key; }

// places go in places, people in people, tags in tags
const tagKind = t => S.places.has(t) ? 'place' : S.people.has(t) ? 'person' : 'tag';
const catOfTag = t => S.tagCategories.find(c => c.tags.includes(t))?.name || '';
async function setTagGroup(t, group, category) {
  const body = { name: t, group };
  if (category !== undefined) body.category = category;
  await api('/api/tag/group', body);
  if (group) setOpen('t:' + group, true);
  await loadState(true);
  const moved = category !== undefined && category !== catOfTag(t);
  toast(group ? `${t} is now inside ${group}` : moved ? `${t} moved to ${category || 'Other'}` : `${t} is on its own again`, { action: 'Undo', onAction: undo });
}
async function newTag(kind, parent = '', category = '') {
  const what = kind === 'place' ? 'place' : kind === 'person' ? 'name' : 'tag';
  const name = await ask({ title: parent ? `New ${what} inside “${parent}”` : `New ${what}`,
    placeholder: kind === 'place' ? 'Like California' : kind === 'person' ? 'Their name' : 'Tag name', ok: 'Create' });
  if (!name) return;
  await api('/api/tag/create', { name, kind, group: parent, category: kind === 'person' ? 'People' : category });
  if (parent) setOpen('t:' + parent, true);
  await loadState(true);
  toast(`Made ${name}${parent ? ` inside ${parent}` : ''}. Press T to give it to photos.`, { action: 'Undo', onAction: undo });
}

/* Groups in the go box (a year's months, albums inside albums, tags inside tags, the box's own sections)
   stay open or folded the way you left them, across visits. */
const opened = (key, auto) => S.manual.has(key) ? S.manual.get(key) : auto;
function setOpen(key, open) { S.manual.set(key, open); store.set('sideOpen', Object.fromEntries(S.manual)); }

/* ------------------------------------------------------------------ what Tab offers on a place (and right-click on photos' places) */

function folderMenu(f) {
  return [
    { label: 'New folder inside…', action: () => newFolder(f) },
    { label: 'Move inside another folder…', action: () => folderParentPicker(f) },
    { label: 'Suggest tags', action: () => runSuggest([f]) },
    { label: 'Rename…', action: () => renameFolder(f) },
    { label: 'Move to Trash…', danger: true, action: () => trashFolder(f) },
  ];
}
function folderParentPicker(f) {
  const par = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
  picker({
    title: `Move “${f.split('/').pop()}” into…`,
    placeholder: 'Type a folder…',
    items: () => [
      par ? { label: 'pics (the top)', value: '' } : null,
      ...S.folders.filter(x => x && x !== f && x !== par && !x.startsWith(f + '/')).map(x => ({ label: folderLabel(x), value: x })),
    ].filter(Boolean),
    onPick: it => moveFolder(f, it.value),
    note: h('span', null, h('kbd', null, '↵'), ' move   ', h('kbd', null, 'esc'), ' close'),
  });
}
function albumMenu(a) {
  const par = albumParentOf(a), bin = isPostedBin(a);
  return [
    { label: 'Copy photos', action: () => copyPhotos(albumPhotoIds(a)) },
    { label: 'Rename…', action: () => renameAlbum(a) },
    { label: S.albumDesc[a] ? 'Edit description…' : 'Add a description…', action: () => editDescription('album', a) },
    screenCount(a) ? { label: `Screen ${plural(screenCount(a), 'new photo')}…`, action: () => startScreening(a) } : null,
    isDraft(a) ? { label: 'Use this post…', action: () => usePost(a) } : null,
    isUsedPost(a) ? { label: 'Back to drafts', action: () => unusePost(a) } : null,
    { label: 'New album inside…', action: () => newAlbum(a) },
    !bin ? { label: holdsDrafts(a) ? '✓ Albums inside are post drafts' : 'Albums inside are post drafts', action: () => setDrafts(a, !holdsDrafts(a)) } : null,
    { label: 'Put inside another album…', action: () => albumParentPicker(a) },
    par ? { label: `Take out of “${par}”`, action: () => setAlbumParent(a, '') } : null,
    { label: 'Share with friends…', action: () => shareSource('album', a) },
    { label: 'Turn into a tag…', action: () => albumToTag(a) },
    { label: 'Delete album…', danger: true, action: () => deleteAlbum(a) },
  ].filter(Boolean);
}
function tagMenu(t) {
  const isPlace = S.places.has(t);
  const page = isPersonTag(t) && personGallery(t);
  return [
    { label: 'Only show these here', kbd: '⇧↵', action: () => addTagFilter(t) },
    { label: 'Hide these here', kbd: '⌥↵', action: () => addTagFilter(t, true) },
    { label: 'Rename or merge…', action: () => renameTag(t) },
    { label: isPlace ? 'New place inside…' : S.people.has(t) ? 'New name inside…' : 'New tag inside…', action: () => newTag(tagKind(t), t) },
    isPlace ? null : { label: 'Category…', action: () => categoryPicker(t) },
    { label: isPlace ? 'Put inside another place…' : 'Put inside another tag…', action: () => tagGroupPicker(t) },
    groupOf(t) ? { label: `Take out of “${groupOf(t)}”`, action: () => setTagGroup(t, '') } : null,
    { label: S.tagDesc[t] ? 'Edit description…' : 'Add a description…', action: () => editDescription('tag', t) },
    ...(page ? shareMenu(page) : [{ label: isPersonTag(t) ? `Make a page for ${niceName(t)}…` : 'Share with friends…', action: () => shareSource('tag', t) }]),
    { label: isPlace ? 'Delete place…' : 'Delete tag…', danger: true, action: () => deleteTag(t) },
  ].filter(Boolean);
}
function savedMenu(s) {
  return [{ label: 'Rename…', action: () => renameSaved(s) }, { label: 'Remove', danger: true, action: () => deleteSaved(s) }];
}

/* ------------------------------------------------------------------ saved searches (⌘S)
   A place to look (all photos, a folder, an album, a tag…) plus stars, + tag / − tag and search words. */
S.saved = store.get('saved', []);
const currentLook = () => ({ view: { ...S.view }, minRating: S.minRating, tagFilter: [...S.tagFilter], tagExclude: [...S.tagExclude], search: S.search });
const lookKey = l => JSON.stringify([l.view.kind, l.view.key, l.minRating, [...l.tagFilter].sort(), [...l.tagExclude].sort(), l.search.trim().toLowerCase()]);
const sameLook = (a, b) => lookKey(a) === lookKey(b);
function lookName(l) {
  const bits = [];
  if (l.view.kind !== 'all') bits.push(viewTitle());
  if (l.minRating) bits.push(l.minRating === 4 ? topRating : starText(l.minRating) + '+');
  bits.push(...l.tagFilter, ...l.tagExclude.map(t => 'not ' + t));
  if (l.search) bits.push(`“${l.search}”`);
  return bits.join(' · ') || 'All photos';
}
async function saveSearch() {
  const l = currentLook();
  if (S.view.kind === 'day' || S.view.kind === 'screen') return toast('This view can’t be saved');
  const had = S.saved.find(s => sameLook(s, l));
  if (had) return toast(`Already saved as “${had.name}”`);
  const name = await ask({ title: 'Save this search', body: 'To come back to it, press F and type its name.', value: lookName(l), ok: 'Save' });
  if (!name) return;
  S.saved = [...S.saved.filter(s => s.name !== name), { name, ...l }];
  store.set('saved', S.saved);
  renderTop(); renderSidebar();
  toast(`Saved “${name}”. F finds it`);
}
function applySaved(s) {
  S.minRating = s.minRating; store.set('minRating', s.minRating);
  S.tagFilter = [...s.tagFilter]; S.tagExclude = [...s.tagExclude];
  S.search = s.search;
  setView({ ...s.view });
}
async function renameSaved(s) {
  const name = await ask({ title: 'Rename saved search', value: s.name, ok: 'Rename' });
  if (!name || name === s.name) return;
  s.name = name; store.set('saved', S.saved);
}
function deleteSaved(s) {
  S.saved = S.saved.filter(x => x !== s); store.set('saved', S.saved); renderTop(); renderSidebar();
  toast(`Removed “${s.name}”`, { action: 'Undo', onAction: () => { S.saved.push(s); store.set('saved', S.saved); renderTop(); renderSidebar(); } });
}

/* ------------------------------------------------------------------ back and forward (⌘← ⌘→)
   Every place you go, and every change of stars, tags or search words there, is a step in the browser's
   history: ⌘← and ⌘→, the mouse's back button and a two-finger swipe walk back and forth.
   Each step remembers the photo you were on. */
const HIST = { idx: 0, ready: false, restoring: false, focus: new Map() };
function remember() {
  if (HIST.restoring) return;
  const look = currentLook();
  const st = history.state && history.state.lb ? history.state : null;
  if (!HIST.ready) {   // the first look after opening takes over this step
    HIST.ready = true; HIST.idx = st ? st.idx : 0;
    history.replaceState({ lb: 1, idx: HIST.idx, look }, '');
    return;
  }
  if (st && lookKey(st.look) === lookKey(look)) return;
  if (S.focus != null) HIST.focus.set(HIST.idx, S.focus);
  HIST.idx++;
  history.pushState({ lb: 1, idx: HIST.idx, look }, '');
}
function placeExists(v) {
  switch (v.kind) {
    case 'folder': return S.folders.includes(v.key);
    case 'album': case 'screen': return S.albums.includes(v.key);
    case 'tag': return S.knownTags.includes(v.key) || !!S.tagGroups[v.key] || S.photos.some(p => hasTag(p, v.key));
    case 'share': return !!gallery(v.key);
    case 'sentto': return sentTo(v.key).length > 0;
    case 'picks': return !!gallery(v.key.split('\t')[0]);
    case 'day': return S.photos.some(p => photoDay(p) === v.key);
  }
  return true;
}
window.addEventListener('popstate', e => {
  const st = e.state;
  if (!st || !st.lb) return;
  if (S.modal) closeModal();
  if (S.compare) closeCompare();
  if (S.mode === 'crop') endCrop();
  const l = st.look;
  HIST.restoring = true;
  S.minRating = l.minRating; store.set('minRating', l.minRating);
  S.tagFilter = [...l.tagFilter]; S.tagExclude = [...l.tagExclude]; S.search = l.search;
  if (l.view.kind === 'screen') { S.screenBatch = null; S.screenPage = 1; }
  setView(placeExists(l.view) ? { ...l.view } : { kind: 'all', key: '' });
  HIST.idx = st.idx;
  HIST.restoring = false;
  const id = HIST.focus.get(st.idx);
  if (id && S.pos.has(id)) { setFocus(id); requestAnimationFrame(scrollToFocus); }
});

/* ------------------------------------------------------------------ the go box (⌘K)
   One box to get anywhere. Type a few letters and ↵ goes there: months and folders, albums, people,
   places, tags, saved searches, galleries, tools and commands. Its last rows search the photos for
   what you typed. With nothing typed it shows where you were lately, what's left to do, and
   everything else folded into sections you walk with the arrows (→ opens, ← closes).
   Tab lists what you can do with the row you're on (rename, share, put inside, delete…).
   It learns: what you picked after typing some letters comes first the next time you type them. */

const GO = { input: null, list: null, foot: null, crumb: null, rows: [], hi: 0, hiKey: null, acts: null, items: [], used: new Map(), tagN: new Map(), c: null };
S.recent = store.get('recent', []);
S.goMemory = store.get('goMemory', {});
S.goUse = store.get('goUse', {});
const viewId = v => v.kind + ':' + (v.key || '');
const goNorm = s => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const filtersOn = () => !!(S.minRating || S.tagFilter.length || S.tagExclude.length || S.search);

function goTagCount(t) {
  if (!GO.tagN.has(t)) GO.tagN.set(t, S.photos.filter(p => hasTag(p, t)).length);
  return GO.tagN.get(t);
}
// every tag, place and name worth listing, with its number of photos (groups count what's inside them)
function goTags() {
  const used = new Map(allTags());
  for (const t of S.explore) { const n = goTagCount(t); if (n) used.set(t, n); }
  for (const g of Object.keys(S.tagGroups)) { const n = goTagCount(g); if (n) used.set(g, n); }
  if (used.has('people')) used.set('people', goTagCount('people'));
  const named = [...S.knownTags, ...Object.keys(S.tagGroups), ...S.tagCategories.flatMap(c => c.tags), ...Object.values(S.tagGroups).flat()];
  for (const t of named) if (!used.has(t)) used.set(t, 0);
  return used;
}
const sentNames = () => [...new Set(S.shares.flatMap(g => g.recipients))].sort((a, b) => a.localeCompare(b));

// one place you can go: what it's called, what it is, how many photos, what Tab offers there
function placeItem(kind, key = '') {
  const c = GO.c, v = { kind, key };
  const it = { id: viewId(v), view: v, run: () => setView({ ...v }) };
  switch (kind) {
    case 'all': return { ...it, label: 'All photos', type: 'Library', count: S.photos.length, words: 'everything library' };
    case 'batch': return S.lastImport.length ? { ...it, label: 'Last import', type: 'Library', count: S.lastImport.filter(id => S.byId.has(id)).length, words: 'imported new card camera' } : null;
    case 'rediscover': return { ...it, label: 'Rediscover', type: 'Library', words: 'daily mix memories favorites' };
    case 'unrated': return { ...it, label: 'Not looked at yet', type: 'Library', count: c.unrated, words: 'unseen new unrated' };
    case 'rejected': return { ...it, label: 'Rejected', type: 'Library', count: c.rejected, words: 'rejects' };
    case 'noplace': return { ...it, label: 'No place yet', type: 'Places', count: S.photos.filter(p => !p.tags.some(t => S.places.has(t))).length, words: 'location missing' };
    case 'twoplaces': return { ...it, label: 'Two places', type: 'Places', count: S.photos.filter(p => p.tags.filter(t => S.places.has(t)).length > 1).length, words: 'location' };
    case 'suggest': return { ...it, label: 'Suggested tags', type: 'Tool', count: S.photos.filter(p => p.sugg.length).length, words: 'suggestions review' };
    case 'nearby': return { ...it, label: 'Names from nearby shots', type: 'Tool', words: 'people faces' };
    case 'folder': {
      if (!S.folders.includes(key) || !key) return null;
      const m = /^(\d{4})\/([a-z]+)$/i.exec(key);
      const mi = m ? monthNames.indexOf(m[2].toLowerCase()) : -1;
      const year = /^\d{4}$/.test(key);
      return { ...it, label: folderLabel(key), short: key.split('/').pop(), type: mi >= 0 ? 'Month' : year ? 'Year' : 'Folder',
        count: c.folder.get(key) || 0, menu: () => folderMenu(key),
        words: mi >= 0 ? `${m[2].slice(0, 3)} ${m[1].slice(2)}` : year ? key.slice(2) : '',
        order: mi >= 0 ? -(+m[1] * 12 + mi) : year ? -(+key * 12 + 11) : 0 };
    }
    case 'album': {
      if (!S.albums.includes(key)) return null;
      const par = albumParentOf(key);
      return { ...it, label: key, sub: par ? albumLabel(par) : '', type: 'Album', count: c.album.get(key) || 0, menu: () => albumMenu(key),
        cls: isPostedBin(key) || isUsedPost(key) ? 'used' : '', tip: S.albumDesc[key] || '' };
    }
    case 'tag': {
      const page = isPersonTag(key) && personGallery(key);
      return { ...it, label: seriesLabel(key), sub: groupOf(key) || '', tag: key, words: key,
        type: S.places.has(key) ? 'Place' : S.people.has(key) ? 'Person' : 'Tag',
        count: GO.used.has(key) ? GO.used.get(key) : goTagCount(key), menu: () => tagMenu(key),
        cls: S.places.has(key) || S.people.has(key) ? '' : 'go-tag', dot: page && page.url ? shareDot(page) : null, tip: S.tagDesc[key] || '' };
    }
    case 'share': {
      const g = gallery(key);
      return g ? { ...it, label: g.title, type: 'Gallery', count: shareIds(g).length, menu: () => shareMenu(g), dot: g.online ? shareDot(g) : null,
        words: 'shared ' + g.recipients.join(' ') } : null;
    }
    case 'sentto': return sentTo(key).length ? { ...it, label: 'Sent to ' + key, type: 'Gallery', count: sentTo(key).length, words: 'shared' } : null;
    case 'screen': return S.albums.includes(key) ? { ...it, label: 'New for ' + key, type: 'To do', count: screenCount(key), run: () => startScreening(key), words: 'screen' } : null;
  }
  return null;
}
function shareDot(g) {
  const ch = shareChanges(g);
  return h('span', { class: 'share-dot' + (ch && ch.any ? ' changed' : ''), title: ch && ch.any ? 'Online, with changes friends don’t see yet' : 'Online' });
}
const savedItem = s => ({ id: 'saved:' + s.name, label: s.name, sub: '', type: 'Saved search', run: () => applySaved(s), menu: () => savedMenu(s), look: s, words: lookName(s) });

function goTools() {
  return [
    { id: 'tool:faces', label: 'Name people', type: 'Tool', count: S.facesWaiting || null, run: openFaces, words: 'faces people names' },
    { id: 'tool:teach', label: 'Teach the tag guesser', type: 'Tool', run: openTeach, words: 'suggestions learn' },
    S.phone && typeof openPhoneModal === 'function' ? { id: 'tool:phone', label: 'Phone', type: 'Tool', run: openPhoneModal, words: 'iphone sync qr' } : null,
    { id: 'tool:location', label: 'Current location', sub: S.currentLocation || 'off', subWord: 'is', type: 'Tool', run: () => openLocation(), words: 'place imports' },
    S.migration ? { id: 'tool:tidy', label: 'Tidy up your old folders', type: 'Tool', run: openTidy } : null,
  ].filter(Boolean);
}

function setSort(v) { S.sort = v; store.set('order', v); $('#sort').value = v; recompute(); }
function toggleAutoAdvance() {
  S.autoAdvance = !S.autoAdvance; store.set('autoAdvance', S.autoAdvance);
  toast(S.autoAdvance ? 'The big view jumps to the next photo after stars or a reject' : 'The big view stays on the photo after stars or a reject');
}
// everything you can do, by name, with its key so you learn it
function goCommands() {
  const v = S.view;
  const C = (label, kbd, run, words = '', id = label) => ({ id: 'cmd:' + id, label, kbd, run, words, type: 'Command' });
  return [
    C('Open big', 'Space', () => S.loupe || openLoupe(), 'loupe view large'),
    C('Back', '⌘←', () => history.back(), 'previous place history'),
    C('Forward', '⌘→', () => history.forward(), 'next place history'),
    C('Previous month (newer)', '⌥↑', () => stepMonth(-1), 'month up'),
    C('Next month (older)', '⌥↓', () => stepMonth(1), 'month down'),
    C('1 star', '1', () => rate(1, true), 'rate rating stars'),
    C('2 stars', '2', () => rate(2, true), 'rate rating'),
    C('3 stars', '3', () => rate(3, true), 'rate rating best'),
    C(topRating, '4', () => rate(4, true), 'rate rating top'),
    C('Clear stars', '0', () => rate(0, true), 'rate rating unrate'),
    C('Reject', 'X', reject, 'bad'),
    C('Brighten', 'B', () => brighten(), 'lighter exposure brightness'),
    C('A third of a stop brighter', '⇧B', () => brighten({ shiftKey: true }), 'brighten exposure lighter'),
    C('Rotate left', 'L', () => rotate(-1), 'turn'),
    C('Rotate right', 'R', () => rotate(1), 'turn'),
    C('Crop', 'C', startCrop, 'cut'),
    C('Zoom to 100% where the pointer is', 'Z', toggleZoom, 'pixels zoom'),
    C('Tag or place…', 'T', tagPicker, 'place location'),
    C('Add to album…', 'A', albumKey),
    C('Share with friends…', 'S', sharePicker, 'gallery link'),
    C('Copy photos', '⌘C', () => copyPhotos(targets()), 'messages clipboard'),
    C('Move to folder…', 'M', movePicker),
    C('Move to Trash…', '⌘⌫', () => trashPhotos(targets()), 'delete'),
    C('Rename photo…', '', renamePhoto, 'file name'),
    C('Keep suggested tags', 'K', () => keepSugg(), 'suggestions'),
    C('Drop suggested tags', 'D', () => dropSugg(), 'suggestions'),
    C('Compare side by side', 'V', openCompare),
    C('Reveal in Finder', '', reveal, 'show file'),
    C('Open in Preview', '', openExternal, 'play video'),
    C('Select all', '⌘A', () => { if (!S.loupe) { S.sel = new Set(S.list); S.selBase = new Set(); paintSel(); renderInfo(); } }),
    C('Undo', '⌘Z', undo),
    C('Show or hide the right panel', 'I', toggleInfo, 'info'),
    C('Show or hide the left sidebar', 'F', toggleSide, 'sidebar folders albums tags'),
    C('Bigger thumbnails', '=', () => zoomTiles(30), 'size larger'),
    C('Smaller thumbnails', '-', () => zoomTiles(-30), 'size'),
    C('Order: newest first', '', () => setSort('folder-rev'), 'sort'),
    C('Order: oldest first', '', () => setSort('folder'), 'sort'),
    C('Order: by date taken', '', () => setSort('date'), 'sort'),
    C('Show any rating', '', () => filterRating(0), 'stars filter all'),
    C('Show 1 star and up', '', () => filterRating(1), 'stars filter rating'),
    C('Show 2 stars and up', '', () => filterRating(2), 'stars filter rating'),
    C('Show 3 stars and up', '', () => filterRating(3), 'stars filter rating'),
    C(`Show only ${topRating}`, '', () => filterRating(4), 'stars filter rating'),
    C('Only show photos tagged…', '', () => tagFilterPicker(false), 'filter'),
    C('Hide photos tagged…', '', () => tagFilterPicker(true), 'filter'),
    filtersOn() ? C('Clear search and filters', '', () => clearFilters(), 'reset') : null,
    C('Save this search', '⌘S', saveSearch, 'remember'),
    C('Import new photos', '', openImport, 'card camera'),
    S.backup ? C('Back up to Cloudflare now', '', backupNow, 'backup save copy online') : null,
    C('New folder…', '', () => newFolder(v.kind === 'folder' ? v.key : '')),
    C('New album…', '', () => newAlbum()),
    C('New tag…', '', () => newTag('tag')),
    C('New place…', '', () => newTag('place'), 'location'),
    C('New name…', '', () => newTag('person'), 'person people'),
    v.kind === 'folder' && v.key ? C('Suggest tags for this folder', '', () => runSuggest([v.key])) : null,
    v.kind === 'rediscover' ? C('Shuffle', '', () => { S.rotation++; setView(v); }) : null,
    v.kind === 'rejected' && S.list.length ? C('Move all rejects to Trash…', '', () => trashPhotos([...S.list]), 'delete') : null,
    v.kind === 'screen' ? C('Next page', '⇧↵', nextScreenPage) : null,
    C(S.autoAdvance ? 'Stay on the photo after rating' : 'Jump to the next photo after rating', '', toggleAutoAdvance, 'auto advance big view', 'advance'),
    C('Keyboard shortcuts', '?', openHelp, 'help keys'),
  ].filter(Boolean);
}

function goPrep(it) {
  it.norm = goNorm(it.label);
  it.words = goNorm([it.label, it.sub, it.words].filter(Boolean).join(' ')).split(/[^a-z0-9]+/).filter(Boolean);
  return it;
}
function goBuild() {
  GO.c = counts(); GO.tagN = new Map(); GO.used = goTags();
  const items = [
    ...['all', 'batch', 'rediscover', 'unrated', 'rejected'].map(k => placeItem(k)),
    ...S.saved.map(savedItem),
    ...S.folders.map(f => placeItem('folder', f)),
    ...S.albums.map(a => placeItem('album', a)),
    ...[...GO.used.keys()].map(t => placeItem('tag', t)),
    ...['noplace', 'twoplaces', 'suggest'].map(k => placeItem(k)),
    S.people.size ? placeItem('nearby') : null,
    ...S.shares.filter(g => !personOf(g)).map(g => placeItem('share', g.id)),
    ...sentNames().map(n => placeItem('sentto', n)),
    ...goTools(), ...goCommands(),
  ];
  GO.items = items.filter(Boolean).map(goPrep);
}

// how good a match: 0 the whole name, 1 the start of it, 2 the start of its words, 3 its initials (nly: Not Looked at Yet), 4 inside a word
function goTier(it, q, qw) {
  const L = it.norm;
  if (L === q) return 0;
  if (L.startsWith(q)) return 1;
  if (qw.every(w => it.words.some(x => x.startsWith(w)))) return 2;
  if (qw.length === 1 && q.length >= 2) {
    const initials = L.split(/[^a-z0-9]+/).filter(Boolean).map(w => w[0]).join('');
    let i = 0;
    for (const ch of initials) if (ch === q[i]) i++;
    if (i === q.length && initials[0] === q[0]) return 3;
  }
  if (L.includes(q)) return 4;
  return -1;
}
function goUseScore(id) {
  const u = S.goUse[id];
  return u ? u.n / (1 + (Date.now() - u.t) / 864e5 / 14) : 0;
}
const goKindRank = it => it.type === 'Command' ? 3 : it.type === 'Tool' ? 2 : it.type === 'Photo' ? 2 : 1;
function goSearch(q) {
  const qn = goNorm(q), qw = qn.split(/[^a-z0-9]+/).filter(Boolean);
  const mem = S.goMemory[qn];
  let found = [];
  for (const it of GO.items) {
    const tier = goTier(it, qn, qw);
    if (tier >= 0) found.push({ it, tier: it.id === mem ? -1 : tier, use: goUseScore(it.id) });
  }
  // photos by file name, when it looks like one
  if (/\d/.test(qn) && qn.length >= 3) {
    for (const p of S.photos) {
      if (found.length > 400) break;
      if (p.name.toLowerCase().includes(qn)) {
        const it = goPrep({ id: 'photo:' + p.id, label: p.name, sub: folderLabel(p.folder), type: 'Photo', run: () => showPhoto(p.id) });
        found.push({ it, tier: it.id === mem ? -1 : 2, use: 0 });
      }
    }
  }
  found.sort((a, b) => a.tier - b.tier || b.use - a.use || goKindRank(a.it) - goKindRank(b.it)
    || (a.it.order || 0) - (b.it.order || 0) || (b.it.count || 0) - (a.it.count || 0) || a.it.label.localeCompare(b.it.label));
  found = found.slice(0, 40);
  const rows = found.map(f => ({ item: f.it, depth: 0, search: true }));
  // and the photos themselves: the words searched here, or everywhere
  const here = S.view.kind !== 'all' || filtersOn();
  const searchRow = everywhere => goPrep({
    id: everywhere ? 'search:all' : 'search:here', type: 'Search', count: searchCount(q, everywhere),
    label: everywhere ? `Search all photos for “${q}”` : `Search ${viewTitle()} for “${q}”`,
    run: () => applySearch(q, everywhere),
  });
  const extra = here ? [searchRow(false), searchRow(true)] : [searchRow(true)];
  const remembered = extra.find(it => it.id === mem);
  for (const it of extra) {
    if (it === remembered) rows.unshift({ item: it, depth: 0, search: true });
    else rows.push({ item: it, depth: 0, search: true });
  }
  return rows;
}
function searchCount(q, everywhere) {
  const was = [S.search, S.view, S.minRating, S.tagFilter, S.tagExclude];
  S.search = q;
  if (everywhere) { S.view = { kind: 'all', key: '' }; S.minRating = 0; S.tagFilter = []; S.tagExclude = []; }
  let n = 0;
  try { for (const p of S.photos) if (inView(p)) n++; }
  finally { [S.search, S.view, S.minRating, S.tagFilter, S.tagExclude] = was; }
  return n;
}
function applySearch(q, everywhere) {
  if (everywhere) {
    S.minRating = 0; store.set('minRating', 0); S.tagFilter = []; S.tagExclude = [];
    S.search = q;
    setView({ kind: 'all', key: '' });
  } else {
    S.search = q;
    recompute();
  }
}

// with nothing typed: where you were lately, what's left to do, your filters, then everything in sections
function goTodo() {
  const out = [];
  const add = (kind, key) => { const it = placeItem(kind, key); if (it && it.count) out.push(it); };
  add('unrated'); add('noplace'); add('twoplaces'); add('suggest');
  if (S.facesWaiting) out.push({ id: 'tool:faces', label: 'Faces to name', type: 'Tool', count: S.facesWaiting, run: openFaces });
  const stale = S.shares.filter(g => g.online && shareChanges(g).any);
  if (stale.length) out.push({ id: 'todo:shares', label: 'Put gallery changes online', type: 'Gallery', count: stale.length, run: () => sharePublishAll(stale.map(g => g.id)),
    tip: stale.map(g => personOf(g) ? `${g.picker || niceName(personOf(g))}’s page` : g.title).join(', ') });
  if (S.migration) out.push({ id: 'tool:tidy', label: 'Tidy up your old folders', type: 'Tool', run: openTidy });
  return out;
}
function goFilters() {
  const out = [];
  const F = (id, label, run) => ({ id: 'filter:' + id, label, type: 'Filter', run, filter: true });
  if (S.search) out.push(F('search', `Searching for “${S.search}”`, () => clearFilters('search')));
  if (S.minRating) out.push(F('rating', S.minRating === 4 ? `Only ${topRating}` : `${starText(S.minRating)} and up`, () => filterRating(0)));
  for (const t of S.tagFilter) out.push(F('+' + t, `Only ${seriesLabel(t)}`, () => { S.tagFilter = S.tagFilter.filter(x => x !== t); recompute(); }));
  for (const t of S.tagExclude) out.push(F('-' + t, `Hiding ${seriesLabel(t)}`, () => { S.tagExclude = S.tagExclude.filter(x => x !== t); recompute(); }));
  if (out.length > 1) out.push(F('all', 'Clear them all', () => clearFilters()));
  return out;
}
function goOutline() {
  const rows = [];
  let sec = '';
  const item = (it, depth, extra = {}) => { if (it) rows.push({ item: it, depth, sec, ...extra }); };
  const hint = text => rows.push({ hint: text, depth: 1, sec });
  const head = (label, key, auto, fill, { menu, n, sub } = {}) => {
    const open = opened('g:' + key, auto);
    if (!sub) sec = key;
    rows.push({ head: true, sub, label, fold: 'g:' + key, open, depth: sub ? 1 : 0, sec, menu, n });
    if (open) fill();
  };
  const here = viewId(S.view);
  const recent = S.recent.filter(v => viewId(v) !== here && placeExists(v)).map(v => placeItem(v.kind, v.key)).filter(Boolean).slice(0, 5);
  if (recent.length) head('Recent', 'recent', true, () => recent.forEach(it => item(it, 1)));
  const todo = goTodo();
  const screens = albumTree().map(([a]) => a).filter(a => screenCount(a)).map(a => placeItem('screen', a));
  if (todo.length || screens.length) head('To do', 'todo', true, () => {
    todo.forEach(it => item(it, 1, { cls: 'todo' }));
    if (screens.length) head('New photos to sort into albums', 'screen', false, () => screens.forEach(it => item(it, 2, { cls: 'todo', short: it.view.key })),
      { sub: true, n: screens.length, menu: () => screens.map(it => ({ label: `Screen ${plural(it.count, 'new photo')} for ${it.view.key}`, action: it.run })) });
  }, { n: todo.length + screens.length });
  const filters = goFilters();
  if (filters.length) head('Filters here', 'filters', true, () => filters.forEach(it => item(it, 1)));

  const lib = ['all', 'batch', 'rediscover', 'unrated', 'rejected'].map(k => placeItem(k)).filter(Boolean);
  head('Library', 'library', false, () => lib.forEach(it => item(it, 1)), { n: lib.length });
  if (S.saved.length) head('Saved searches', 'saved', false, () => S.saved.forEach(s => item(savedItem(s), 1)), { n: S.saved.length });

  // folders: years hold months
  const kids = new Map();
  for (const f of S.folders) {
    if (!f) continue;
    const parent = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(f);
  }
  const walk = (parent, depth) => {
    for (const f of kids.get(parent) || []) {
      const has = kids.has(f), open = has && opened('f:' + f, false);
      item(placeItem('folder', f), depth, { short: true, fold: has ? 'f:' + f : null, open });
      if (open) walk(f, depth + 1);
    }
  };
  head('Folders', 'folders', false, () => walk('', 1), { n: S.folders.filter(Boolean).length, menu: () => [{ label: 'New folder…', action: () => newFolder('') }] });

  head('Albums', 'albums', false, () => {
    if (!S.albums.length) hint('Press A to put photos in an album');
    const hidden = new Set();
    for (const [a, depth] of albumTree()) {
      const par = albumParentOf(a);
      if (par && (hidden.has(par) || !opened('a:' + par, false))) { hidden.add(a); continue; }
      const has = S.albumKids.has(a);
      item(placeItem('album', a), depth + 1, { short: true, fold: has ? 'a:' + a : null, open: has && opened('a:' + a, false) });
    }
  }, { n: S.albums.length, menu: () => [{ label: 'New album…', action: () => newAlbum() }] });

  // tags, places and names: groups fold, most used first
  const used = GO.used;
  const top = [...used].filter(([t]) => !groupOf(t)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const tagRows = (list, depth) => {
    for (const [t] of list) {
      const inside = (S.tagGroups[t] || []).filter(m => used.has(m));
      const open = !!inside.length && opened('t:' + t, false);
      item(placeItem('tag', t), depth, { short: true, fold: inside.length ? 't:' + t : null, open });
      if (open && depth < 7) tagRows(inside.map(m => [m, used.get(m)]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])), depth + 1);
    }
  };
  const catOf = name => top.filter(([t]) => S.tagCategories.find(c => c.name === name)?.tags.includes(t));
  const people = catOf('People');
  if (people.length) head('People', 'people', false, () => tagRows(people, 1), { n: people.length, menu: () => [{ label: 'New name…', action: () => newTag('person') }] });
  const places = catOf('Places');
  head('Places', 'places', false, () => {
    tagRows(places, 1);
    const none = placeItem('noplace'), two = placeItem('twoplaces');
    item(none, 1, { cls: none.count ? 'todo' : 'dim' });
    if (two.count || S.view.kind === 'twoplaces') item(two, 1, { cls: two.count ? 'todo' : 'dim' });
    item(goTools().find(it => it.id === 'tool:location'), 1);
  }, { n: places.length, menu: () => [{ label: 'New place…', action: () => newTag('place') }, { label: 'Current location…', action: () => openLocation() }] });
  const filed = new Set(S.tagCategories.flatMap(c => c.tags));
  const cats = S.tagCategories.filter(c => c.name !== 'People' && c.name !== 'Places').map(c => [c.name, catOf(c.name)]);
  cats.push(['Other', top.filter(([t]) => !filed.has(t))]);
  const nTags = cats.reduce((n, [, ts]) => n + ts.length, 0);
  head('Tags', 'tags', false, () => {
    if (!nTags) hint('Press T to tag photos');
    for (const [name, tags] of cats) {
      if (!tags.length) continue;
      const cat = name === 'Other' ? '' : name;
      head(name, 'cat:' + name, true, () => tagRows(tags, 2), { sub: true, n: tags.length, menu: () => [{ label: `New tag in ${name}…`, action: () => newTag('tag', '', cat) }] });
    }
  }, { n: nTags, menu: () => [{ label: 'New tag…', action: () => newTag('tag') }] });

  const galleries = S.shares.filter(g => !personOf(g));
  const names = sentNames();
  head('Shared', 'shared', false, () => {
    if (!galleries.length) hint('Press S to share photos with friends');
    galleries.forEach(g => item(placeItem('share', g.id), 1));
    if (names.length) head('Sent to', 'sentto', false, () => names.forEach(n => item(placeItem('sentto', n), 2, { short: n })), { sub: true, n: names.length });
  }, { n: galleries.length });

  const tools = [goTools()[0], S.people.size ? placeItem('nearby') : null, placeItem('suggest'), goTools()[1],
    goTools().find(it => it.id === 'tool:phone'), goTools().find(it => it.id === 'tool:tidy')].filter(Boolean);
  head('Tools', 'tools', false, () => tools.forEach(it => item(it, 1)), { n: tools.length });

  // ← goes to the row a row sits under
  rows.forEach((r, i) => {
    for (let j = i - 1; j >= 0; j--) if (!rows[j].hint && rows[j].depth < r.depth) { r.parent = j; break; }
  });
  return rows;
}

const rowKey = r => r.head ? 'h:' + r.fold : r.hint ? 'hint' : (r.sec || '') + '|' + r.item.id;
const selectable = r => r && !r.hint;
function goRowEl(r, i) {
  if (r.hint) return h('div', { class: 'go-hint', style: `--d:${r.depth}` }, r.hint);
  const it = r.item;
  const here = it && it.view && viewId(it.view) === viewId(S.view);
  const label = r.head ? r.label : r.short === true ? (it.short || it.label) : typeof r.short === 'string' ? r.short : it.label;
  const sub = r.head || r.short ? '' : it.sub;
  const right = r.head ? (r.n ? h('span', { class: 'go-n' }, r.n) : null)
    : it.kbd ? h('kbd', null, it.kbd)
    : it.count != null ? h('span', { class: 'go-n' }, it.count.toLocaleString()) : null;
  return h('div', {
    class: ['go-row', r.head ? 'go-head' + (r.sub ? ' go-subhead' : '') : '', i === GO.hi ? 'hi' : '', here ? 'on' : '', r.cls || '', it?.cls || ''].filter(Boolean).join(' '),
    style: `--d:${r.depth}`, title: it?.tip || null,
    onmousemove: () => { if (GO.hi !== i) { GO.hi = i; goPaintHi(); } },
    onmousedown: e => e.preventDefault(),   // keep typing in the box
    onclick: e => goPick(i, e),
  },
    h('span', { class: 'go-caret' + (r.fold ? ' has' : '') + (r.open ? ' open' : ''), onclick: r.fold ? e => { e.stopPropagation(); goFold(i, !r.open); } : null }, r.fold ? '▸' : ''),
    h('span', { class: 'go-label' }, label, sub ? h('span', { class: 'go-sub' }, ` ${it.subWord || 'in'} ${sub}`) : null),
    it?.dot || null,
    r.search && !String(it.label).startsWith(it.type) ? h('span', { class: 'go-type' }, it.type) : null,
    right);
}
function goPaintHi() {
  [...GO.list.children].forEach((el, i) => el.classList.toggle('hi', i === GO.hi));
  const el = GO.list.children[GO.hi];
  if (el) el.scrollIntoView({ block: 'nearest' });
  GO.hiKey = GO.rows[GO.hi] ? rowKey(GO.rows[GO.hi]) : null;
  goFoot();
}
function goFoot() {
  const r = GO.rows[GO.hi];
  const k = (key, what) => [h('kbd', null, key), ' ' + what + '   '];
  const bits = [];
  if (!r) bits.push(GO.acts ? 'Nothing matches' : 'Type to search');
  else if (GO.acts) bits.push(k('↵', 'do it'), k('⇧⇥', 'back'));
  else if (r.head) bits.push(r.open ? k('←', 'fold') : k('→', 'open'), r.menu ? k('⇥', 'more') : null);
  else if (r.item.filter) bits.push(k('↵', 'remove this filter'));
  else if (r.item.type === 'Command') bits.push(k('↵', 'do it'));
  else {
    bits.push(k('↵', 'go'));
    if (r.item.tag) bits.push(k('⇧↵', 'only these here'), k('⌥↵', 'hide these'));
    if (r.item.menu) bits.push(k('⇥', 'more'));
    if (r.fold) bits.push(r.open ? k('←', 'fold') : k('→', 'open'));
  }
  bits.push(k('esc', 'close'));
  put(GO.foot, ...bits.flat().filter(Boolean));
}
function goRender() {
  const q = GO.input.value.trim();
  const rows = GO.acts ? GO.acts.list.filter(a => !q || goNorm(a.item.label).includes(goNorm(q))) : q ? goSearch(q) : goOutline();
  GO.rows = rows;
  let hi = GO.hiKey ? rows.findIndex(r => rowKey(r) === GO.hiKey) : -1;
  if (hi < 0) hi = rows.findIndex(r => selectable(r) && !r.head);
  if (hi < 0) hi = rows.findIndex(selectable);
  GO.hi = Math.max(0, hi);
  put(GO.list, ...rows.map(goRowEl));
  if (!rows.length) GO.list.append(h('div', { class: 'go-empty' }, GO.acts ? 'Nothing matches' : 'Nothing here'));
  GO.input.placeholder = GO.acts ? `${GO.acts.title} › type to narrow down…` : 'Search   F';
  goPaintHi();
}
function goMove(d) {
  const n = GO.rows.length;
  let i = GO.hi;
  for (let s = 0; s < n; s++) {
    i = clamp(i + Math.sign(d), 0, n - 1);
    if (selectable(GO.rows[i]) && (Math.abs(d) === 1 || GO.rows[i].head && !GO.rows[i].sub)) break;
    if (i === 0 || i === n - 1) break;
  }
  if (selectable(GO.rows[i])) { GO.hi = i; goPaintHi(); }
}
function goFold(i, open) {
  const r = GO.rows[i];
  if (!r || !r.fold) return;
  GO.hi = i; GO.hiKey = rowKey(r);
  setOpen(r.fold, open);
  goRender();
}
function learnGo(it) {
  const q = goNorm(GO.input.value);
  if (q && !GO.acts) {
    delete S.goMemory[q];
    S.goMemory[q] = it.id;
    const keys = Object.keys(S.goMemory);
    if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete S.goMemory[k];
    store.set('goMemory', S.goMemory);
  }
  if (it.id.startsWith('search:') || it.filter) return;
  S.goUse[it.id] = { n: goUseScore(it.id) + 1, t: Date.now() };
  const ids = Object.keys(S.goUse);
  if (ids.length > 500) {
    ids.sort((a, b) => goUseScore(a) - goUseScore(b));
    for (const id of ids.slice(0, ids.length - 500)) delete S.goUse[id];
  }
  store.set('goUse', S.goUse);
}
function goPick(i, e) {
  const r = GO.rows[i];
  if (!selectable(r)) return;
  if (r.head) { goFold(i, !r.open); return; }
  const it = r.item;
  if (GO.acts) { goHide(); it.run(); return; }
  learnGo(it);
  goHide();   // a pick closes the sidebar too (user's request)
  if (it.tag && e && (e.shiftKey || e.altKey)) addTagFilter(it.tag, e.altKey);
  else it.run();
}
function goActions() {
  const r = GO.rows[GO.hi];
  if (!r || r.hint || GO.acts) return;
  const it = r.item;
  const menu = (r.head ? r.menu : it.menu)?.() || [];
  const list = [];
  if (!r.head) list.push({ label: it.type === 'Command' ? 'Do it' : 'Go there', kbd: '', action: () => { learnGo(it); it.run(); } });
  list.push(...menu.filter(m => m && !m.sep && !m.row));
  if (list.length < 2 && !r.head) return;
  if (!list.length) return;
  GO.acts = {
    title: r.head ? r.label : it.label, back: { q: GO.input.value, key: rowKey(r) },
    list: list.map(m => ({ item: { id: 'act:' + m.label, label: m.label, kbd: m.kbd || '', run: m.action, cls: m.danger ? 'go-danger' : '' }, depth: 0 })),
  };
  GO.input.value = ''; GO.hiKey = null;
  goRender();
}
function goBack() {
  const b = GO.acts.back;
  GO.acts = null;
  GO.input.value = b.q; GO.hiKey = b.key;
  goRender();
}
/* F: the search field at the top of the left sidebar. Typing there swaps the sidebar's list for the
   results (places, commands, photo search) until you pick one, press Esc or click away; then the list is back.
   F shows the sidebar (it stays) and puts the cursor in the field. */
const SIDE = { body: null, results: null, temp: false };
function buildSide() {
  GO.input = h('input', { class: 'go-input', placeholder: 'Search   F', autocomplete: 'off', spellcheck: 'false' });
  GO.list = h('div', { class: 'go-list' });
  GO.foot = h('div', { class: 'go-foot' });
  SIDE.body = h('div', { class: 'side-body' });
  SIDE.results = h('div', { class: 'side-results', hidden: true }, GO.list, GO.foot);
  GO.input.addEventListener('input', () => { GO.hiKey = null; goSync(); });
  GO.input.addEventListener('keydown', goKey);
  GO.input.addEventListener('focus', () => goSync());
  GO.input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== GO.input) goClose(); }, 0));
  put($('#side'), h('div', { class: 'side-top' }, h('div', { class: 'brand' }, h('span', { class: 'logo' }), 'Lightbox'), GO.input), SIDE.body, SIDE.results);
}
// the results show while the field has the keys and something typed (or a row's actions open)
const goActive = () => !!GO.input && document.activeElement === GO.input && !!(GO.input.value.trim() || GO.acts);
function goSync() {
  const on = goActive();
  if (on && SIDE.results.hidden) goBuild();
  SIDE.results.hidden = !on; SIDE.body.hidden = on;
  if (on) goRender();
}
function goClose() {
  GO.acts = null; GO.hiKey = null;
  if (GO.input.value) GO.input.value = '';
  if (document.activeElement === GO.input) GO.input.blur();
  SIDE.results.hidden = true; SIDE.body.hidden = false;
  if (SIDE.temp) {
    SIDE.temp = false;
    document.body.classList.add('no-side');
    renderTimeline(); scrollToFocus();
  }
}
function openGo(q = '') {
  if (S.compare || S.check || S.faces || S.mode === 'crop') return;
  if (S.modal) closeModal();
  if (S.loupe) closeLoupe();   // the big view covers the sidebar
  if (!S.side) toggleSide();   // the sidebar comes in and stays
  GO.input.value = q;
  GO.input.focus();
  GO.input.select();
  goSync();
}
// the F key: brings the sidebar in with the cursor in its search, or takes it away if it's showing
// (in the big view the sidebar is covered, so F there always goes to the search)
function goKeyF() {
  if (S.side && !S.loupe) { toggleSide(); return; }
  openGo();
}
// Esc, or ↵ with nothing typed: the search and the sidebar both go away
function goHide() { goClose(); if (S.side) toggleSide(); }
function goKey(e) {
  e.stopPropagation();
  const k = e.key, cmd = e.metaKey || e.ctrlKey;
  const stop = () => e.preventDefault();
  if (cmd && /^[kf]$/i.test(k)) { stop(); goClose(); return; }
  if (cmd && /^s$/i.test(k)) { stop(); goClose(); saveSearch(); return; }
  if (k === 'Escape') { stop(); GO.acts ? goBack() : goHide(); return; }
  if (!goActive()) { if (k === 'Enter') { stop(); goHide(); } return; }
  const empty = !GO.input.value;
  const r = GO.rows[GO.hi];
  if (k === 'ArrowDown' || k === 'ArrowUp') { stop(); goMove((k === 'ArrowDown' ? 1 : -1) * (e.altKey ? 99 : 1)); return; }
  if (k === 'PageDown' || k === 'PageUp') { stop(); for (let n = 0; n < 10; n++) goMove(k === 'PageDown' ? 1 : -1); return; }
  if (empty && (k === 'Home' || k === 'End')) { stop(); GO.hi = k === 'Home' ? -1 : GO.rows.length; goMove(k === 'Home' ? 1 : -1); return; }
  if (empty && !GO.acts && r && (k === 'ArrowRight' || k === 'ArrowLeft')) {
    stop();
    if (k === 'ArrowRight') { if (r.fold && !r.open) goFold(GO.hi, true); else if (r.fold) goMove(1); }
    else if (r.fold && r.open) goFold(GO.hi, false);
    else if (r.parent != null) { GO.hi = r.parent; goPaintHi(); }
    return;
  }
  if (k === 'Tab') { stop(); if (e.shiftKey) { if (GO.acts) goBack(); } else goActions(); return; }
  if (k === 'Backspace' && empty && GO.acts) { stop(); goBack(); return; }
  if (k === 'Enter') { stop(); goPick(GO.hi, e); }
}
// the rest of the app calls this when something changed; the box follows along while it's open

/* ------------------------------------------------------------------ the left sidebar (F shows or hides it)
   Exactly the sidebar from before the go box, brought back on 2026-12-15. When shown it takes its own
   column, so the photos move over instead of being covered. */
S.side = false;   // Lightbox always opens with the sidebar closed (user's request)
localStorage.removeItem('lb.side');
S.expanded = new Set(store.get('expanded', []));
S.albumsClosed = new Set(store.get('albumsClosed', []));
S.albumsOpen = new Set(store.get('albumsOpen', []));   // posted albums start closed, these are the ones you opened
function toggleSide() {
  S.side = !S.side; SIDE.temp = false;
  document.body.classList.toggle('no-side', !S.side);
  if (S.side) renderSide();
  renderTimeline(); scrollToFocus();
}
document.body.classList.toggle('no-side', !S.side);
buildSide();

function isActive(kind, key = '') { return S.view.kind === kind && S.view.key === key; }

function sideItem({ label, count, kind, key = '', depth = 0, caret, extra, drop, menu, drag, dragType = 'text/x-folder', tip, cls = '' }) {
  const el = h('div', {
    class: `item ${isActive(kind, key) ? 'on' : ''} ${cls}`,
    style: `padding-left:${12 + depth * 14}px`,
    onclick: () => setView({ kind, key }),
  },
    caret || h('span', { class: 'caret' }),
    h('span', { class: 'label', title: tip || label }, label),
    extra || null,
    count != null ? h('span', { class: 'n' }, count.toLocaleString()) : null);
  if (menu) el.addEventListener('contextmenu', e => { e.preventDefault(); showMenu(e.clientX, e.clientY, menu()); });
  if (drop) {
    el.addEventListener('dragover', e => {
      const types = e.dataTransfer.types;
      if (types.includes('text/x-photos') || (drop.folder && types.includes('text/x-folder')) || (drop.album && types.includes('text/x-album'))) {
        e.preventDefault(); el.classList.add('drop');
      }
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop'));
    el.addEventListener('drop', e => {
      e.preventDefault(); el.classList.remove('drop');
      const ids = e.dataTransfer.getData('text/x-photos');
      const folder = e.dataTransfer.getData('text/x-folder');
      const album = e.dataTransfer.getData('text/x-album');
      if (ids) drop.photos(JSON.parse(ids));
      else if (folder && drop.folder) drop.folder(folder);
      else if (album && drop.album && album !== key) drop.album(album);
    });
  }
  if (drag) {
    el.draggable = true;
    el.addEventListener('dragstart', e => { e.dataTransfer.setData(dragType, drag); e.dataTransfer.effectAllowed = 'move'; });
  }
  return el;
}

function section(title, ...rest) {
  return h('div', { class: 'sec' }, h('div', { class: 'sec-h' }, h('span', null, title), ...rest));
}

function renderSide() {
  const c = counts();
  const side = SIDE.body;
  const scroll = side.scrollTop;
  const out = [];

  if (S.migration) {
    out.push(h('button', { class: 'tidy', onclick: openTidy }, h('b', null, 'Tidy up your old folders'), h('span', null, 'See the plan before anything moves')));
  }

  out.push(section('Library'));
  out.push(sideItem({ label: 'All photos', count: S.photos.length, kind: 'all' }));
  if (S.lastImport.length) out.push(sideItem({ label: 'Last import', kind: 'batch', count: S.lastImport.filter(id => S.byId.has(id)).length }));
  out.push(sideItem({ label: 'Rediscover', kind: 'rediscover', tip: 'A daily mix of photos with two stars or more' }));
  out.push(sideItem({ label: 'Not looked at yet', count: c.unrated, kind: 'unrated', cls: c.unrated ? '' : 'dim' }));
  out.push(sideItem({ label: 'Rejected', count: c.rejected, kind: 'rejected', cls: c.rejected ? '' : 'dim' }));
  const nSugg = S.photos.filter(p => p.sugg.length).length;
  out.push(h('div', { class: 'item teach-item', style: 'padding-left:12px', onclick: openFaces },
    h('span', { class: 'caret' }), h('span', { class: 'label' }, 'Name people'),
    S.facesWaiting ? h('span', { class: 'n', title: 'New groups of faces' }, S.facesWaiting.toLocaleString()) : null));

  if (S.saved.length) {
    out.push(section('Saved searches'));
    const now = currentLook();
    for (const s of S.saved) {
      const el = h('div', { class: 'item' + (sameLook(s, now) ? ' on' : ''), style: 'padding-left:12px', onclick: () => applySaved(s) },
        h('span', { class: 'caret' }), h('span', { class: 'label', title: s.name }, s.name));
      el.addEventListener('contextmenu', e => { e.preventDefault(); showMenu(e.clientX, e.clientY, [
        { label: 'Rename…', action: () => renameSaved(s).then(renderSidebar) },
        { label: 'Remove', danger: true, action: () => deleteSaved(s) },
      ]); });
      out.push(el);
    }
  }

  out.push(section('Folders', h('button', { class: 'add', title: 'New folder', onclick: () => newFolder('') }, '+')));
  const kids = new Map();
  for (const f of S.folders) {
    if (!f) continue;
    const parent = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(f);
  }
  const walk = (parent, depth) => {
    for (const f of kids.get(parent) || []) {
      const has = kids.has(f);
      // the folder you're in always shows, so the highlight is never hidden inside a closed year
      const open = S.expanded.has(f) || (S.view.kind === 'folder' && S.view.key.startsWith(f + '/'));
      const caret = h('span', {
        class: 'caret' + (has ? ' has' : '') + (open ? ' open' : ''),
        onclick: e => {
          e.stopPropagation();
          if (!has) return;
          open ? S.expanded.delete(f) : S.expanded.add(f);
          store.set('expanded', [...S.expanded]);
          renderSidebar();
        },
      }, has ? '▸' : '');
      out.push(sideItem({
        label: f.split('/').pop(), count: c.folder.get(f) || 0, kind: 'folder', key: f, depth, caret, drag: f,
        drop: { photos: ids => movePhotos(ids, f), folder: src => moveFolder(src, f) },
        menu: () => [
          { label: 'New folder inside', action: () => newFolder(f) },
          { label: 'Suggest tags', action: () => runSuggest([f]) },
          { label: 'Rename…', action: () => renameFolder(f) },
          { sep: true },
          { label: 'Move to Trash…', danger: true, action: () => trashFolder(f) },
        ],
      }));
      if (has && open) walk(f, depth + 1);
    }
  };
  walk('', 0);

  const albumsHead = section('Albums', h('button', { class: 'add', title: 'New album', onclick: () => newAlbum() }, '+'));
  // dropping an album on the heading takes it out of the album it's in
  albumsHead.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('text/x-album')) { e.preventDefault(); albumsHead.classList.add('drop'); } });
  albumsHead.addEventListener('dragleave', () => albumsHead.classList.remove('drop'));
  albumsHead.addEventListener('drop', e => {
    e.preventDefault(); albumsHead.classList.remove('drop');
    const a = e.dataTransfer.getData('text/x-album');
    if (a && albumParentOf(a)) setAlbumParent(a, '');
  });
  out.push(albumsHead);
  if (!S.albums.length) out.push(h('div', { class: 'empty-side' }, 'Press A to put photos in an album'));
  const hiddenUnder = new Set();
  for (const [a, depth] of albumTree()) {
    const par = albumParentOf(a);
    if (par && (hiddenUnder.has(par) || (isPostedBin(par) ? !S.albumsOpen.has(par) : S.albumsClosed.has(par)))) { hiddenUnder.add(a); continue; }
    const has = S.albumKids.has(a);
    const bin = isPostedBin(a);
    const open = bin ? S.albumsOpen.has(a) : !S.albumsClosed.has(a);
    const caret = h('span', {
      class: 'caret' + (has ? ' has' : '') + (has && open ? ' open' : ''),
      onclick: e => {
        e.stopPropagation();
        if (!has) return;
        const set = bin ? S.albumsOpen : S.albumsClosed;
        (open !== bin) ? set.add(a) : set.delete(a);
        store.set('albumsClosed', [...S.albumsClosed]); store.set('albumsOpen', [...S.albumsOpen]);
        renderSidebar();
      },
    }, has ? '▸' : '');
    out.push(sideItem({
      label: a, count: c.album.get(a) || 0, kind: 'album', key: a, depth, caret,
      extra: screenCount(a) ? h('span', { class: 'to-screen', title: `${plural(screenCount(a), 'new photo')} to screen`,
        onclick: e => { e.stopPropagation(); startScreening(a); } }) : null,
      cls: (has ? 'parent' : '') + (bin || isUsedPost(a) ? ' used' : ''),
      tip: S.albumDesc[a] ? `${a}: ${S.albumDesc[a]}` : a,
      drag: a, dragType: 'text/x-album',
      drop: {
        photos: ids => meta('addAlbum', { album: a }, ids).then(() => toast(`Added to ${a}`)),
        album: src => setAlbumParent(src, a),
      },
      menu: () => [
        { label: 'Rename…', action: () => renameAlbum(a) },
        { label: S.albumDesc[a] ? 'Edit description…' : 'Add a description…', action: () => editDescription('album', a) },
        screenCount(a) ? { label: `Screen ${plural(screenCount(a), 'new photo')}…`, action: () => startScreening(a) } : null,
        { sep: true },
        isDraft(a) ? { label: 'Use this post…', action: () => usePost(a) } : null,
        isUsedPost(a) ? { label: 'Back to drafts', action: () => unusePost(a) } : null,
        isDraft(a) || isUsedPost(a) ? { sep: true } : null,
        { label: 'New album inside…', action: () => newAlbum(a) },
        !bin ? { label: holdsDrafts(a) ? '✓ Albums inside are post drafts' : 'Albums inside are post drafts', action: () => setDrafts(a, !holdsDrafts(a)) } : null,
        { label: 'Put inside another album…', action: () => albumParentPicker(a) },
        par ? { label: `Take out of “${par}”`, action: () => setAlbumParent(a, '') } : null,
        { sep: true },
        { label: 'Share with friends…', action: () => shareSource('album', a) },
        { label: 'Turn into a tag…', action: () => albumToTag(a) },
        { label: 'Delete album…', danger: true, action: () => deleteAlbum(a) },
      ].filter(Boolean),
    }));
  }

  out.push(...shareSidebar());

  const used = new Map(allTags());
  for (const t of S.explore) {
    const n = S.photos.filter(p => hasTag(p, t)).length;
    if (n) used.set(t, n);
  }
  const isPlace = t => S.places.has(t);
  const tagRow = (t, n, depth, extra) => sideItem({
    label: seriesLabel(t), count: n, kind: 'tag', key: t, cls: (isPlace(t) || S.people.has(t) ? '' : 'tag') + (extra ? ' group' : ''), depth, extra,
    tip: S.tagDesc[t] ? `${t}: ${S.tagDesc[t]}` : t,
    drop: { photos: ids => isPlace(t)
      ? meta('setPlace', { place: t }, ids).then(() => toast(`Placed in ${t}`))
      : meta('addTag', { tag: t }, ids).then(() => toast(`Tagged ${t}`)) },
    menu: () => [
      { label: 'Rename or merge…', action: () => renameTag(t) },
      { label: 'Show only these with current view', action: () => addTagFilter(t) },
      { label: 'Hide these from current view', action: () => addTagFilter(t, true) },
      isPlace(t) ? null : { label: 'Category…', action: () => categoryPicker(t) },
      { label: isPlace(t) ? 'Put inside another place…' : 'Put inside another tag…', action: () => tagGroupPicker(t) },
      { label: S.tagDesc[t] ? 'Edit description…' : 'Add a description…', action: () => editDescription('tag', t) },
      { label: 'Share with friends…', action: () => shareSource('tag', t) },
      { sep: true },
      { label: isPlace(t) ? 'Delete place…' : 'Delete tag…', danger: true, action: () => deleteTag(t) },
    ].filter(Boolean),
  });
  const groups = Object.keys(S.tagGroups);
  for (const g of groups) {
    const n = S.photos.filter(p => hasTag(p, g)).length;
    if (n) used.set(g, n);
  }
  const rows = [...used].filter(([t]) => !groupOf(t))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  // groups fold with a ▸ arrow; places start closed except the one holding the current location
  const groupOpen = store.get('groupOpen', {});
  const isGroupOpen = t => t in groupOpen ? groupOpen[t]
    : !isPlace(t) || tagsInside(t).has(S.currentLocation);
  const rowsFor = (tags, depth = 0, items = []) => {
    for (const [t, n] of tags) {
      const kids = (S.tagGroups[t] || []).filter(m => used.has(m));
      if (!kids.length) {
        const row = tagRow(t, n, depth);
        if (depth) row.classList.add('child');
        row.style.setProperty('--depth', depth);
        items.push(row);
        continue;
      }
      const open = isGroupOpen(t);
      const own = S.photos.filter(p => p.tags.includes(t)).length;
      const caret = h('span', {
        class: 'caret has' + (open ? ' open' : ''),
        onclick: e => {
          e.stopPropagation();
          groupOpen[t] = !open;
          store.set('groupOpen', groupOpen);
          renderSidebar();
        },
      }, '▸');
      const row = tagRow(t, open ? own : n, depth);
      row.replaceChild(caret, row.firstChild);
      row.classList.add('parent');
      if (depth) row.classList.add('child');
      row.style.setProperty('--depth', depth);
      if (open && !own) row.querySelector('.n').textContent = '';
      row.querySelector('.n').title = open
        ? `${own.toLocaleString()} tagged ${t} itself · ${n.toLocaleString()} with everything inside`
        : `${n.toLocaleString()} with everything inside`;
      items.push(row);
      if (open && depth < 6) rowsFor(kids.map(m => [m, used.get(m)])
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])), depth + 1, items);
    }
    return items;
  };
  // a heading you can fold; it stays open while something inside it is showing
  const fold = (head, items, key, open = true, sub = false) => {
    const isOpen = store.get('show.' + key, open) || items.some(el => el.classList?.contains('on'));
    const d = h('details', { open: isOpen, class: sub ? 'fold sub' : 'fold' }, h('summary', null, head), items);
    d.addEventListener('toggle', () => { if (d.isConnected) store.set('show.' + key, d.open); });
    return d;
  };
  const catOf = name => rows.filter(([t]) => S.tagCategories.find(c => c.name === name)?.tags.includes(t));
  const placed = new Set(S.tagCategories.flatMap(c => c.tags));

  // People
  const people = catOf('People');
  if (people.length) out.push(fold(h('span', { class: 'sec-t' }, 'People'), rowsFor(people), 'People', false));

  // Places: one per photo
  const noPlace = S.photos.filter(p => !p.tags.some(isPlace)).length;
  const twoPlaces = S.photos.filter(p => p.tags.filter(isPlace).length > 1).length;
  out.push(fold(h('span', { class: 'sec-t' }, 'Places'), [
    h('button', { class: 'location-btn', title: 'New imports get this place', onclick: () => openLocation() },
      h('span', null, 'Current location'), h('b', null, S.currentLocation || 'Off')),
    ...rowsFor(catOf('Places')),
    h('div', { class: 'side-divider' }),
    sideItem({ label: 'No place yet', count: noPlace, kind: 'noplace', cls: noPlace ? 'todo' : 'dim', tip: 'Photos without a place. Press T to give them one.' }),
    twoPlaces || S.view.kind === 'twoplaces' ? sideItem({ label: 'Two places', count: twoPlaces, kind: 'twoplaces', cls: twoPlaces ? 'todo' : 'dim', tip: 'Photos with more than one place. Press T to pick one.' }) : null,
  ].filter(Boolean), 'Places'));

  // Tags: every other category, each one folds
  const tagHead = section('Tags');
  out.push(tagHead);
  if (!rows.some(([t]) => !isPlace(t) && !S.people.has(t))) out.push(h('div', { class: 'empty-side' }, 'Press T to tag photos'));
  const cats = S.tagCategories.filter(c => c.name !== 'People' && c.name !== 'Places').map(c => [c.name, catOf(c.name)]);
  cats.push(['Other', rows.filter(([t]) => !placed.has(t))]);
  for (const [name, tags] of cats) {
    if (!tags.length) continue;
    out.push(fold(name, rowsFor(tags), name, true, true));
  }
  out.push(section('Tools'));
  if (S.people.size || S.view.kind === 'nearby') out.push(sideItem({ label: 'Names from nearby shots', kind: 'nearby' }));
  if (nSugg || S.view.kind === 'suggest') out.push(sideItem({ label: 'Suggested tags', count: nSugg, kind: 'suggest' }));
  out.push(h('div', { class: 'item teach-item', style: 'padding-left:12px', onclick: openTeach },
    h('span', { class: 'caret' }), h('span', { class: 'label' }, 'Teach the tag guesser')));
  put(side, ...out);
  side.scrollTop = scroll;
}

function shareSidebar() {
  const out = [section('Shared')];
  if (!S.shares.length) out.push(h('div', { class: 'empty-side' }, 'Press S to share photos with friends'));
  for (const g of S.shares) {
    const ch = shareChanges(g);
    const dot = !g.online ? null : h('span', {
      class: 'share-dot' + (ch.any ? ' changed' : ''),
      title: ch.any ? 'Online, with changes friends don’t see yet' : 'Online',
    });
    out.push(sideItem({
      label: g.title, count: shareIds(g).length, kind: 'share', key: g.id, extra: dot,
      tip: g.title + (g.recipients.length ? ` · sent to ${g.recipients.join(', ')}` : ''),
      drop: { photos: ids => shareAdd(g.id, ids) },
      menu: () => shareMenu(g),
    }));
  }
  const names = [...new Set(S.shares.flatMap(g => g.recipients))].sort((a, b) => a.localeCompare(b));
  if (names.length) {
    const isOpen = store.get('show.sentTo', false) || S.view.kind === 'sentto';
    const d = h('details', { open: isOpen, class: 'fold sub' }, h('summary', null, 'Sent to'),
      names.map(n => sideItem({ label: n, count: sentTo(n).length, kind: 'sentto', key: n, depth: 1,
        tip: `What you sent ${n}: ${sentTo(n).map(g => g.title).join(', ')}` })));
    d.addEventListener('toggle', () => { if (d.isConnected) store.set('show.sentTo', d.open); });
    out.push(d);
  }
  return out;
}

function renderSidebar() {
  if (S.side || SIDE.temp) renderSide();
  if (!goActive()) return;
  goBuild();
  goRender();
}

/* ------------------------------------------------------------------ top bar, banner, status */

const seriesLabel = t => ({ pool: 'pool halls', bart: 'BART', transit: 'public transit' })[t] || t;

function viewTitle() {
  const v = S.view;
  return {
    rediscover: 'Rediscover', nearby: 'Names from nearby shots', day: v.kind === 'day' ? dayLabel(v.key) : '',
    all: 'All photos', unrated: 'Not looked at yet', rejected: 'Rejected', suggest: 'Suggested tags to check',
    batch: 'Last import', share: shareTitle(), sentto: shareTitle(), picks: shareTitle(), folder: folderLabel(v.key), album: albumLabel(v.key), screen: `New for ${albumLabel(v.key)}`, noplace: 'No place yet', twoplaces: 'Two places',
    tag: (S.places.has(v.key) || S.people.has(v.key) ? '' : '#') + seriesLabel(v.key),
  }[v.kind] || 'Photos';
}

function albumLabel(a) {
  const path = [a];
  for (let x = albumParentOf(a); x && !path.includes(x); x = albumParentOf(x)) path.unshift(x);
  return path.join(' / ');
}

// albums and tags can carry a few words saying what they're for, shown under the title
function renderDesc() {
  const el = $('#desc');
  const v = S.view;
  const kind = v.kind === 'album' || v.kind === 'tag' ? v.kind : null;
  if (!kind) { el.hidden = true; put(el); return; }
  if (el.querySelector('textarea')) return;  // being edited
  const text = (kind === 'album' ? S.albumDesc : S.tagDesc)[v.key] || '';
  const a = v.key;
  const kids = kind === 'album' ? (S.albumKids.get(a) || []) : [];
  let note = null;
  if (kind === 'album' && holdsDrafts(a)) {
    const drafts = kids.filter(k => !isPostedBin(k)).length;
    const used = (S.albumKids.get(S.albumDrafts[a]) || []).length;
    note = h('span', { class: 'desc-kids' }, plural(drafts, 'draft') + (used ? ` · ${used} used` : ''));
  } else if (kind === 'album' && isDraft(a)) {
    note = h('button', { class: 'btn small primary', onclick: () => usePost(a), title: `Tag its photos posted and move it to ${S.albumDrafts[albumParentOf(a)] || 'posted'}` }, 'Use this post');
  } else if (kind === 'album' && isUsedPost(a)) {
    note = h('span', { class: 'desc-kids' }, S.albumUsed[a] ? `Used ${dayLabel(S.albumUsed[a])}  ` : 'Used  ',
      h('button', { class: 'link', onclick: () => unusePost(a) }, 'Back to drafts'));
  } else if (kids.length) note = h('span', { class: 'desc-kids' }, `Holds ${plural(kids.length, 'album')}`);
  const n = kind === 'album' ? screenCount(a) : 0;
  const screen = n ? h('button', { class: 'btn small primary', onclick: () => startScreening(a), title: 'New photos this album hasn\'t looked at yet' }, `Screen ${plural(n, 'new photo')}`)
    : kind === 'album' && !isPostedBin(a) && !isUsedPost(a) ? h('span', { class: 'desc-kids' }, 'Up to date') : null;
  el.hidden = false;
  put(el,
    text ? h('span', { class: 'desc-text', title: 'Click to edit', onclick: () => editDescription(kind, a) }, text)
      : h('button', { class: 'desc-add', onclick: () => editDescription(kind, a) }, '+ Add a description'),
    note, screen);
}

function editDescription(kind, name) {
  if (!isActive(kind, name)) setView({ kind, key: name });
  const el = $('#desc');
  const text = (kind === 'album' ? S.albumDesc : S.tagDesc)[name] || '';
  const ta = h('textarea', { rows: 1, placeholder: kind === 'album' ? 'What is this album for?' : 'What does this tag mean?', spellcheck: 'true' });
  ta.value = text;
  let done = false;
  const fit = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; };
  const finish = async save => {
    if (done) return; done = true;
    const v = ta.value.trim();
    put(el);
    if (save && v !== text) {
      await api(`/api/${kind}/describe`, { name, text: v });
      await loadState(true);
    } else renderDesc();
  };
  ta.addEventListener('input', fit);
  ta.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  ta.addEventListener('blur', () => finish(true));
  el.hidden = false;
  put(el, ta, h('span', { class: 'desc-hint' }, h('kbd', null, '↵'), ' save  ', h('kbd', null, '⇧↵'), ' new line  ', h('kbd', null, 'esc'), ' cancel'));
  fit();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

function filterRating(r) {
  S.minRating = r;
  store.set('minRating', r);
  recompute();
}

function renderTop() {
  $('#title').textContent = viewTitle();
  renderDesc();
  const n = S.list.length, s = S.sel.size;
  $('#count').textContent = plural(n, 'photo') + (s > 1 ? ` · ${s} selected` : '');
  const seg = $('#starFilter');
  put(seg, ...[0, ...ratings].map(r => h('button', {
    class: S.minRating === r ? 'on' : '',
    title: r === 4 ? topRating : r ? `${r}+ stars` : 'Any rating',
    onclick: () => filterRating(r),
  }, r === 4 ? topRating : r ? starText(r) + '+' : 'All')));
  const tf = $('#tagFilter');
  const chip = (t, out) => h('span', { class: 'chip filter' + (out ? ' exclude' : '') },
    h('span', {
      class: 'clk', title: out ? `Hiding photos tagged ${t}. Click to show only these instead.` : `Only photos tagged ${t}. Click to hide these instead.`,
      onclick: () => flipTagFilter(t),
    }, out ? h('span', { class: 'minus' }, '−') : null, h('span', { class: 'name' }, t)),
    h('button', { title: 'Remove this filter', onclick: () => { S.tagFilter = S.tagFilter.filter(x => x !== t); S.tagExclude = S.tagExclude.filter(x => x !== t); recompute(); } }, '×'));
  put(tf,
    S.search ? h('span', { class: 'chip filter search-chip' },
      h('span', { class: 'clk', title: 'Change the search (F)', onclick: () => openGo(S.search) }, `“${S.search}”`),
      h('button', { title: 'Stop searching', onclick: () => clearFilters('search') }, '×')) : null,
    ...S.tagFilter.map(t => chip(t, false)),
    ...S.tagExclude.map(t => chip(t, true)),
    h('button', { class: 'btn ghost small', onclick: () => tagFilterPicker(false), title: 'Only show photos with a tag' }, '+ tag'),
    h('button', { class: 'btn ghost small', onclick: () => tagFilterPicker(true), title: 'Hide photos with a tag' }, '− tag'),
    (S.minRating || S.tagFilter.length || S.tagExclude.length || S.search) && !S.saved.some(s => sameLook(s, currentLook())) && S.view.kind !== 'day'
      ? h('button', { class: 'btn ghost small save-look', onclick: saveSearch, title: 'Save this search, to find it again with F' }, 'Save ⌘S') : null);
  $('#sort').value = S.sort;
  $('#sort').hidden = ['rediscover', 'day', 'batch', 'screen'].includes(S.view.kind);
}

function renderBanner() {
  const b = $('#banner');
  const v = S.view;
  const parts = [];
  if (v.kind === 'batch') {
    parts.push(h('div', { class: 'note' }, 'In shooting order.',
      h('button', { class: 'link', onclick: () => openLocation(true) }, 'Change location for this batch…')));
  }
  if (v.kind === 'rediscover') {
    parts.push(h('div', { class: 'note' }, 'A daily mix of photos with two stars or more, each from a different day.',
      h('button', { class: 'btn small', onclick: () => { S.rotation++; setView(v); } }, 'Shuffle')));
  }
  if (v.kind === 'day' && S.returnView) {
    parts.push(h('div', { class: 'note' }, h('button', { class: 'link', onclick: backFromDay }, '← Back to selection')));
  }
  if (v.kind === 'rejected' && S.list.length) {
    parts.push(h('div', { class: 'note' }, `${plural(S.list.length, 'photo')} marked as rejects. `,
      h('button', { class: 'btn danger small', onclick: () => trashPhotos([...S.list]) }, 'Move all to Trash…')));
  }
  if (v.kind === 'nearby' && S.list.length) {
    parts.push(h('div', { class: 'note' }, 'Names come from shots taken within a minute. ', h('kbd', null, 'K'), ' tags the selected photos with them, ', h('kbd', null, 'D'), ' dismisses them. In Info or the big view, click + or × for one name.'));
  }
  if (v.kind === 'suggest' && S.list.length) {
    parts.push(h('div', { class: 'note' }, 'Tags your Mac suggests. Nothing is saved until you keep it. Use + tag to review one tag at a time. ',
      h('kbd', null, 'K'), ' keeps a photo\'s suggestions, ', h('kbd', null, 'D'), ' drops them. Click one suggestion to keep just that one, or its × to drop it. ',
      h('kbd', null, '⌘A'), ' then ', h('kbd', null, 'K'), ' keeps everything shown.'));
  }
  if (v.kind === 'screen') {
    const a = v.key;
    const ps = S.list.map(id => S.byId.get(id));
    const dated = ps.filter(p => p.date);
    const after = screenAfter(a);
    const pages = (S.screenPage || 1) - 1 + Math.ceil(after / BATCH) + 1;
    const range = dated.length ? `${dayLabel(photoDay(dated[0]))}${photoDay(dated[0]) !== photoDay(dated[dated.length - 1]) ? ' – ' + dayLabel(photoDay(dated[dated.length - 1])) : ''}. ` : '';
    parts.push(h('div', { class: 'note' },
      ps.length ? [h('b', null, `Page ${S.screenPage || 1} of ${pages}`), ` · ${range}Select the ones that belong and press `, h('kbd', null, 'A'),
        ', then ', h('kbd', null, '⇧↵'), ' for the next page. The rest are crossed off for this album.']
        : `Nothing new for ${a}.`,
      ps.length ? nextPageButton(a, ps, after) : null,
      h('button', { class: 'link', onclick: () => setView({ kind: 'album', key: a }) }, `← Back to ${a}`)));
  }
  if (v.kind === 'unrated' && S.list.length) {
    parts.push(h('div', { class: 'note' }, 'Photos you haven\'t opened in the big view yet. Press ',
      h('kbd', null, 'Space'), ' to go through them. Each one counts as seen once you move past it.'));
  }
  parts.push(...shareBanner());
  put(b, ...parts);
}

function renderStatus() {
  const st = $('#status');
  const bits = [];
  if (S.visualPending) bits.push(h('span', null, 'Indexing photos for search…'));
  if (S.pending > 0) bits.push(h('span', { class: 'saving' }, 'Saving to files…'));
  else bits.push(h('span', { class: 'saved' }, 'All changes saved in your photo files'));
  if (S.canUndo) bits.push(h('button', { class: 'link', onclick: undo }, `Undo ${S.canUndo} (${isMac ? '⌘' : 'Ctrl+'}Z)`));
  put(st, h('div', null, ...bits),
    h('div', { class: 'st-keys' },
      backupBit(),
      h('button', { class: 'link', onclick: () => openGo() }, 'Search ', h('kbd', null, 'F')),
      h('button', { class: 'link', onclick: openHelp }, 'Shortcuts ', h('kbd', null, '?'))));
}

/* The off-site backup (tools/backup.py) in the status bar: how old the last one is, in red past 2 days.
   Right-aligned beside the keys, so its changing length never moves anything else. */
function backupBit() {
  const b = S.backup;
  if (!b) return null;
  const now = Date.now() / 1000;
  const ago = s => s < 120 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago`
    : s < 48 * 3600 ? `${Math.round(s / 3600)} h ago` : `${Math.floor(s / 86400)} days ago`;
  const age = b.lastOk ? now - b.lastOk : Infinity;
  const failed = b.error && (b.lastTry || 0) > (b.lastOk || 0);
  let text, warn = age > 2 * 86400;
  if (b.running) text = 'Backing up to Cloudflare…';
  else if (!b.lastOk) text = failed ? `Cloudflare backup failed: ${b.error}` : 'Not backed up to Cloudflare yet';
  else if (warn) text = failed ? `Cloudflare backup failing: ${b.error}. Last good one ${ago(age)}` : `Last Cloudflare backup: ${ago(age)}`;
  else text = `Backed up to Cloudflare ${ago(age)}` + (failed ? ` · last try failed: ${b.error}` : '');
  if (!b.lastOk && !b.running) warn = true;
  return h('span', { class: 'st-backup' + (warn && !b.running ? ' warn' : ''), title: text }, text);
}
setInterval(() => {         // the age moves on by itself; the backup finishes on its own
  const el = document.querySelector('#status .st-backup');
  if (el) el.replaceWith(backupBit() || '');
}, 60 * 1000);
async function backupNow() {
  const r = await api('/api/backup/now', {});
  toast(r.running ? 'A backup is already running' : 'Backing up to Cloudflare. The status bar shows when it’s done.');
  await loadState(true);
}

/* ------------------------------------------------------------------ grid */

function renderGrid() {
  const g = $('#grid');
  g.style.setProperty('--tile', S.tile + 'px');
  S.tiles = new Map();
  const frag = document.createDocumentFragment();
  const groups = new Set(S.list.map(id => groupKey(S.byId.get(id))));
  const headers = groups.size > 1;
  let last = null;
  for (const id of S.list) {
    const p = S.byId.get(id);
    const k = groupKey(p);
    if (headers && k !== last) {
      frag.append(h('div', { class: 'ghead' }, groupLabel(k)));
      last = k;
    }
    const el = tileEl(p);
    S.tiles.set(id, el);
    frag.append(el);
  }
  if (S.view.kind === 'screen' && S.list.length)
    frag.append(h('div', { class: 'screen-foot' }, nextPageButton(S.view.key, S.list.map(id => S.byId.get(id)), screenAfter(S.view.key))));
  if (!S.list.length) {
    let msg = 'Nothing here.';
    if (!S.photos.length) msg = 'No photos yet. Import some with the Import button.';
    else if (S.minRating || S.tagFilter.length || S.tagExclude.length || S.search) msg = 'No photos match these filters.';
    else if (S.view.kind === 'album') msg = S.albumKids.has(S.view.key)
      ? 'Nothing in here yet. Photos you add to this album or the albums inside it show up here.'
      : 'This album is empty. Select photos and press A, or drag them onto the album.';
    else if (S.view.kind === 'rediscover') msg = 'Give a photo at least two stars to see it here.';
    else if (S.view.kind === 'rejected') msg = 'No rejects. Press X on a photo to mark it.';
    else if (S.view.kind === 'unrated') msg = "You've looked at everything. Nice.";
    else if (S.view.kind === 'screen') msg = `${S.view.key} is up to date. New photos you import will show up here.`;
    else if (S.view.kind === 'suggest') msg = 'All suggestions checked.';
    else if (S.view.kind === 'nearby') msg = 'No nearby names to suggest. Name someone in a photo to see suggestions on neighboring shots.';
    const filtered = S.minRating || S.tagFilter.length || S.tagExclude.length;
    const ways = S.photos.length ? [
      S.search ? h('button', { class: 'btn small', onclick: () => clearFilters('search') }, 'Clear search') : null,
      filtered ? h('button', { class: 'btn small', onclick: () => clearFilters('filters') }, S.search ? 'Clear the other filters' : 'Clear filters') : null,
      (S.search || filtered) && S.view.kind !== 'all' ? h('button', { class: 'btn small', onclick: () => setView({ kind: 'all', key: '' }) }, 'Look in all photos') : null,
    ].filter(Boolean) : [];
    frag.append(h('div', { class: 'empty' }, msg, ways.length ? h('div', { class: 'empty-ways' }, ways) : null));
  }
  put(g, frag);
  scrollToFocus();
  renderTimeline();
}

/* The months down the right edge of the grid: click one to jump there. ⌥↑ and ⌥↓ do the same from the keyboard. */
function renderTimeline() {
  const tl = $('#timeline'), g = $('#grid');
  const heads = [...g.querySelectorAll('.ghead')];
  tl.hidden = heads.length < 3 || g.scrollHeight < g.clientHeight * 1.5;
  if (tl.hidden) return;
  const total = g.scrollHeight;
  let lastYear = null;
  put(tl, heads.map(el => {
    const label = el.textContent;
    const top = headTop(el);
    const year = (/\b(\d{4})\b/.exec(label) || [])[1] || null;
    const short = label.replace(/^\d{4}\s*\/\s*/, '').replace(/\s+\d{4}$/, '');
    const showYear = year && year !== lastYear;
    lastYear = year || lastYear;
    return h('button', {
      class: 'tl-m' + (showYear ? ' year' : ''), title: label, onmousedown: e => e.preventDefault(),
      style: `top:${(top / total * 100).toFixed(2)}%`,
      onclick: () => jumpToHead(el),
    }, h('span', { class: 'tl-label' }, showYear ? year + ' · ' + short.slice(0, 3) : short.slice(0, 3)));
  }));
  paintTimeline();
}
function paintTimeline() {
  const tl = $('#timeline'), g = $('#grid');
  if (tl.hidden) return;
  const heads = [...g.querySelectorAll('.ghead')];
  let cur = 0;
  heads.forEach((el, i) => { if (headTop(el) <= g.scrollTop + 60) cur = i; });
  [...tl.children].forEach((b, i) => b.classList.toggle('on', i === cur));
}
const firstTileAfter = el => { let t = el.nextElementSibling; while (t && !t.classList.contains('tile')) t = t.nextElementSibling; return t; };
const headTop = el => { const t = firstTileAfter(el); return t ? t.offsetTop - 34 : el.offsetTop; };
function jumpToHead(el) {
  // focus the first photo after this heading, so the keyboard carries on from there
  const t = firstTileAfter(el);
  if (t) setFocus(t.dataset.id);
  $('#grid').scrollTop = headTop(el);
}
// the first photo of the previous / next month (or album section) in this view
function jumpGroup(d) {
  if (!S.list.length) return;
  const keyOf = id => groupKey(S.byId.get(id));
  const starts = [];
  S.list.forEach((id, i) => { if (!i || keyOf(id) !== keyOf(S.list[i - 1])) starts.push(i); });
  const at = S.pos.get(S.focus) ?? 0;
  let k = starts.length - 1;
  while (k > 0 && starts[k] > at) k--;
  // going back from inside a month lands on its first photo first
  const target = d < 0 ? (at > starts[k] ? starts[k] : starts[Math.max(0, k - 1)]) : starts[Math.min(starts.length - 1, k + 1)];
  setFocus(S.list[target]);
  if (!S.loupe) {
    const el = S.tiles.get(S.list[target]);
    const hd = el && el.previousElementSibling;
    if (hd && hd.classList.contains('ghead')) $('#grid').scrollTop = headTop(hd);
  }
}
$('#grid').addEventListener('scroll', () => requestAnimationFrame(paintTimeline), { passive: true });
window.addEventListener('resize', () => { clearTimeout(window.tlTimer); window.tlTimer = setTimeout(renderTimeline, 150); });

function tileEl(p) {
  const img = h('img', { src: thumbUrl(p), loading: 'lazy', decoding: 'async', alt: '', draggable: 'false' });
  img.dataset.src = thumbUrl(p);
  const el = h('div', { class: 'tile', draggable: 'true' }, img, h('div', { class: 'badge' }));
  el.dataset.id = p.id;
  paintTileEl(el, p);
  return el;
}

function paintTileEl(el, p) {
  el.classList.toggle('sel', S.sel.has(p.id));
  el.classList.toggle('focus', S.focus === p.id);
  el.classList.toggle('rej', p.rating < 0);
  el.classList.toggle('picked', S.view.kind === 'screen' && p.albums.length > 0 && inAlbum(p, S.view.key));
  const b = el.querySelector('.badge');
  put(b, ...[
    p.rating === 4 ? hardLabel() : null,
    p.rating > 0 && p.rating < 4 ? h('span', { class: 'stars r' + p.rating, 'aria-label': ratingLabel(p.rating) }, starText(p.rating)) : null,
    p.rating < 0 ? h('span', { class: 'x' }, '✕') : null,
    p.kind === 'video' ? h('span', { class: 'vid' }, '▶') : null,
    S.view.kind === 'suggest' && p.sugg.length ? h('span', { class: 'tsugg' }, shownSuggestions(p).join(' · ')) : null,
    S.view.kind === 'nearby' ? h('span', { class: 'tsugg' }, nearbyNames(p).map(m => m.name + '?').join(' · ')) : null,
    !p.tags.some(t => !isPlaceTag(t)) && p.rating >= 0 ? h('span', { class: 'dot untagged', title: 'No tags yet. Press T to tag it.' }) : null,
  ].filter(Boolean));
  const img = el.firstChild;
  const want = thumbUrl(p);
  if (img.dataset.src !== want) {
    img.dataset.src = want;
    swapAfterTurn(img, want, () => img.dataset.src === want);
  }
}

const TURN_MS = 220;
async function swapAfterTurn(img, url, stillWanted, after) {
  const pre = new Image();
  pre.src = url;
  try { await pre.decode(); } catch { return; }
  const wait = TURN_MS - (performance.now() - (+img.dataset.turnAt || 0));
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  if (!stillWanted()) return;
  img.style.transition = 'none';
  img.src = url;
  img.style.transform = '';
  img.dataset.rot = '0';
  if (after) after(pre);
  void img.offsetWidth;
  img.style.transition = '';
}

function paintTile(id) {
  const el = S.tiles.get(id), p = S.byId.get(id);
  if (el && p) paintTileEl(el, p);
}

function paintSel() {
  for (const [id, el] of S.tiles) {
    el.classList.toggle('sel', S.sel.has(id));
    el.classList.toggle('focus', S.focus === id);
  }
  $('#count').textContent = plural(S.list.length, 'photo') + (S.sel.size > 1 ? ` · ${S.sel.size} selected` : '');
}

function scrollToFocus() {
  const el = S.tiles.get(S.focus);
  if (el) el.scrollIntoView({ block: 'nearest' });
}

function setFocus(id, extend) {
  if (!id) return;
  if (S.loupe && S.focus && S.focus !== id) markSeen(S.focus);
  S.focus = id;
  S.focusIdx = S.pos.get(id) ?? 0;
  if (extend) {
    // ⇧+arrows grow a run from the anchor, keeping photos picked earlier with ⇧-click
    if (!S.anchor || !S.pos.has(S.anchor)) S.anchor = id;
    const a = S.pos.get(S.anchor), b = S.pos.get(id);
    S.sel = new Set([...S.selBase, ...S.list.slice(Math.min(a, b), Math.max(a, b) + 1)]);
  } else {
    S.sel = new Set([id]);
    S.selBase = new Set();
    S.anchor = id;
  }
  paintSel(); scrollToFocus(); renderInfo();
  if (S.loupe) renderLoupe();
}

function moveFocus(dir, extend) {
  const L = S.list;
  if (!L.length) return;
  let i = S.pos.get(S.focus);
  if (i == null) return setFocus(L[0]);
  if (dir === 'left') i = Math.max(0, i - 1);
  else if (dir === 'right') i = Math.min(L.length - 1, i + 1);
  else if (dir === 'home') i = 0;
  else if (dir === 'end') i = L.length - 1;
  else {
    const cur = S.tiles.get(S.focus);
    const r = cur.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const step = dir === 'down' ? 1 : -1;
    let rowTop = null, best = null, bestD = Infinity;
    for (let j = i + step; j >= 0 && j < L.length; j += step) {
      const rr = S.tiles.get(L[j]).getBoundingClientRect();
      if (dir === 'down' ? rr.top <= r.top + 2 : rr.top >= r.top - 2) continue;
      if (rowTop === null) rowTop = rr.top;
      if (Math.abs(rr.top - rowTop) > 2) break;
      const d = Math.abs(rr.left + rr.width / 2 - cx);
      if (d < bestD) { bestD = d; best = j; }
    }
    if (best == null) return;
    i = best;
  }
  setFocus(L[i], extend);
}

// a drag let go outside Lightbox that nothing took (dragover keeps firing while the drag is over the page)
let lastDragOver = 0;
document.addEventListener('dragover', () => { lastDragOver = performance.now(); }, true);
function droppedOutside(e) { return e.dataTransfer.dropEffect === 'none' && performance.now() - lastDragOver > 250; }

function albumPhotoIds(a) {
  if (S.view.kind === 'album' && S.view.key === a) return [...S.list];
  return S.photos.filter(p => inAlbum(p, a)).map(p => p.id);
}

// photos onto the clipboard as real files, to paste into Messages, Mail, Finder…
let copying = false;
async function copyPhotos(ids) {
  if (!ids.length || copying) return;
  copying = true;
  if (ids.length > 3) toast(`Copying ${plural(ids.length, 'photo')}…`);
  try {
    const r = await api('/api/copy', { ids });
    toast(`${r.count === 1 ? 'Photo' : plural(r.count, 'photo')} copied. Press ⌘V in Messages to paste ${r.count === 1 ? 'it' : 'them'}`);
  } finally { copying = false; }
}

function targets() {
  if (S.loupe) return S.focus ? [S.focus] : [];
  const ids = S.list.filter(id => S.sel.has(id));
  return ids.length ? ids : (S.focus ? [S.focus] : []);
}

// mouse: click picks, cmd-click / shift-click add or remove, double-click opens big, marquee, drag
(function gridMouse() {
  const g = $('#grid');
  let marquee = null;
  g.addEventListener('click', e => {
    const t = e.target.closest('.tile');
    if (!t) return;
    const id = t.dataset.id;
    // ⇧-click and ⌘-click both add or remove just that photo, wherever it is on the page
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id);
      S.focus = id; S.anchor = id; S.focusIdx = S.pos.get(id);
      S.selBase = new Set([...S.sel].filter(x => x !== id));
      paintSel(); renderInfo();
      return;
    }
    setFocus(id);
  });
  // a double-click opens it big too, but Space is the way
  g.addEventListener('dblclick', e => {
    const t = e.target.closest('.tile');
    if (t && !(e.shiftKey || e.metaKey || e.ctrlKey)) { setFocus(t.dataset.id); openLoupe(); }
  });
  g.addEventListener('contextmenu', e => {
    const t = e.target.closest('.tile');
    if (!t) return;
    e.preventDefault();
    if (!S.sel.has(t.dataset.id)) setFocus(t.dataset.id);
    showMenu(e.clientX, e.clientY, photoMenu());
  });
  g.addEventListener('dragstart', e => {
    const t = e.target.closest('.tile');
    if (!t) return;
    if (!S.sel.has(t.dataset.id)) setFocus(t.dataset.id);
    const ids = targets();
    e.dataTransfer.setData('text/x-photos', JSON.stringify(ids));
    if (ids.length === 1) {
      const p = S.byId.get(ids[0]);
      const name = p.kind === 'image' ? p.name.replace(/\.[^.]+$/, '') + '.jpg' : p.name;
      e.dataTransfer.setData('DownloadURL', `${p.kind === 'image' ? 'image/jpeg' : 'application/octet-stream'}:${name}:${location.origin}/send/${p.id}`);
    }
    e.dataTransfer.effectAllowed = 'copyMove';
    const ghost = h('div', { class: 'drag-ghost' }, ids.length > 1 ? plural(ids.length, 'photo') : S.byId.get(ids[0]).name);
    document.body.append(ghost);
    e.dataTransfer.setDragImage(ghost, 10, 10);
    setTimeout(() => ghost.remove(), 0);
  });
  g.addEventListener('dragend', e => {
    const ids = e.dataTransfer.dropEffect === 'none' && droppedOutside(e) ? targets() : null;
    if (ids && ids.length) copyPhotos(ids);
  });
  g.addEventListener('mousedown', e => {
    if (e.button !== 0 || e.target.closest('.tile')) return;
    const gr = g.getBoundingClientRect();
    if (e.clientX > gr.right - 14) return; // scrollbar
    const base = e.metaKey || e.ctrlKey || e.shiftKey ? new Set(S.sel) : new Set();
    const start = { x: e.clientX, y: e.clientY + g.scrollTop };
    const box = h('div', { class: 'marquee' });
    g.append(box);
    marquee = { start, box, base };
    e.preventDefault();
  });
  window.addEventListener('mousemove', e => {
    if (!marquee) return;
    const gr = g.getBoundingClientRect();
    const cur = { x: e.clientX, y: e.clientY + g.scrollTop };
    const x0 = Math.min(marquee.start.x, cur.x), x1 = Math.max(marquee.start.x, cur.x);
    const y0 = Math.min(marquee.start.y, cur.y), y1 = Math.max(marquee.start.y, cur.y);
    Object.assign(marquee.box.style, {
      left: x0 - gr.left + 'px', top: y0 - gr.top + 'px', width: x1 - x0 + 'px', height: y1 - y0 + 'px',
    });
    const sel = new Set(marquee.base);
    let lastHit = null;
    for (const [id, el] of S.tiles) {
      const r = el.getBoundingClientRect();
      const ty0 = r.top + g.scrollTop, ty1 = r.bottom + g.scrollTop;
      if (r.right > x0 && r.left < x1 && ty1 > y0 && ty0 < y1) { sel.add(id); lastHit = id; }
    }
    S.sel = sel;
    if (lastHit) { S.focus = lastHit; S.focusIdx = S.pos.get(lastHit); }
    paintSel();
    if (e.clientY > gr.bottom - 30) g.scrollTop += 20;
    if (e.clientY < gr.top + 30) g.scrollTop -= 20;
  });
  window.addEventListener('mouseup', () => {
    if (!marquee) return;
    marquee.box.remove();
    marquee = null;
    S.anchor = S.focus;
    S.selBase = new Set([...S.sel].filter(x => x !== S.focus));
    renderInfo();
  });
})();

/* ------------------------------------------------------------------ actions */

async function meta(op, extra = {}, ids = targets()) {
  if (!ids.length) return;
  const j = await api('/api/meta', { ids, op, ...extra });
  updatePhotos(j.photos);
  S.pending = Math.max(S.pending, j.photos.length ? 1 : 0);
  renderStatus();
  pollPending();
  return j.photos;
}

// toggle: pressing the stars a photo already has clears them (when every selected photo has them)
async function rate(value, toggle) {
  const ids = targets();
  if (!ids.length) return;
  const id = S.focus;
  if (toggle && value > 0 && ids.every(i => S.byId.get(i).rating === value)) value = 0;
  await meta('rate', { value }, ids);
  if (value > 0 && S.loupe && S.autoAdvance && S.pos.get(id) === S.focusIdx) next(1);
}

// by mouse: the photo under the pointer (or the selection it's part of); the same stars again clear them
function rateIds(value, ids) {
  if (value < 0) return meta('reject', {}, ids);
  if (ids.every(i => S.byId.get(i).rating === value)) value = 0;
  return meta('rate', { value }, ids);
}

/* B: brighten the photo by the right amount for it (the original is kept); B again takes it off.
   ⇧B: a third of a stop brighter each time. */
const expLabel = e => {
  const a = Math.abs(e), t = Math.round(a * 3);
  const n = Math.abs(a * 3 - t) < 0.05 ? (Math.floor(t / 3) || '') + ['', '⅓', '⅔'][t % 3] || '0' : a.toFixed(1);
  return (e > 0 ? 'brighter ' : 'darker ') + n + ' stop' + (a > 1.01 ? 's' : '');
};
async function brighten(e) {
  const ids = targets().filter(id => S.byId.get(id)?.canBrighten);
  if (!ids.length) return toast("This kind of file can't be brightened here");
  const ps = ids.map(id => S.byId.get(id));
  let value;
  if (e && e.shiftKey) value = Math.min(2.5, Math.round(((ps[0].exp || 0) + 1 / 3) * 3) / 3);
  else value = ps.every(p => p.exp > 0) ? 0 : 'auto';
  const out = await meta('brighten', { value }, ids);
  if (!out) return;
  if (value === 0) toast(ids.length > 1 ? `Took the brightening off ${plural(ids.length, 'photo')}` : 'Back to the original light');
  else if (ids.length === 1) {
    const p = S.byId.get(ids[0]);
    toast(p.exp > 0 ? `Brightened: ${expLabel(p.exp)}. The original is kept` : 'Already bright enough');
  } else toast(`Brightened ${plural(out.filter(p => p.exp > 0).length, 'photo')}. The originals are kept`);
}

async function reject() {
  const ids = targets();
  if (!ids.length) return;
  const id = S.focus;
  await meta('reject', {}, ids);
  if (S.loupe && S.autoAdvance && S.pos.get(id) === S.focusIdx) next(1);
}

async function rotate(dir) {
  const ids = targets().filter(id => S.byId.get(id).canRotate);
  if (!ids.length) return toast("This kind of file can't be rotated here");
  for (const id of ids) {
    const el = S.tiles.get(id);
    if (el) {
      const img = el.firstChild;
      const deg = (+img.dataset.rot || 0) + dir * 90;
      img.dataset.rot = deg;
      img.dataset.turnAt = performance.now();
      img.style.transform = `rotate(${deg}deg)`;
    }
  }
  if (S.loupe) loupeRotate(dir);
  await meta('rotate', { dir }, ids);
}

async function markSeen(id) {
  const p = S.byId.get(id);
  if (!p || p.seen) return;
  try {
    const j = await api('/api/seen', { ids: [id] });
    if (j.photos.length) updatePhotos(j.photos);
  } catch {}
}

async function undo() {
  const j = await api('/api/undo');
  if (j.undone) toast(`Undid ${j.undone}`);
  else toast('Nothing to undo');
  await loadState(true);
  pollPending();
}

async function movePhotos(ids, folder) {
  const j = await api('/api/move', { ids, folder });
  await loadState(true);
  toast(j.moved ? `Moved ${plural(j.moved, 'photo')} to ${folderLabel(folder)}` : 'Already in that folder',
    j.moved ? { action: 'Undo', onAction: undo } : {});
}

async function trashPhotos(ids) {
  if (!ids.length) return;
  const ok = await confirmBox({
    title: `Move ${plural(ids.length, 'photo')} to the Trash?`,
    body: 'You can put them back from the Trash in Finder.',
    ok: 'Move to Trash', danger: true,
  });
  if (!ok) return;
  const j = await api('/api/trash', { ids });
  await loadState(true);
  toast(`Moved ${plural(j.trashed, 'photo')} to the Trash`);
}

async function newFolder(parent) {
  const name = await ask({ title: `New folder in ${folderLabel(parent)}`, placeholder: 'Folder name', ok: 'Create' });
  if (!name) return;
  const j = await api('/api/folder/create', { parent, name });
  if (parent) setOpen('f:' + parent, true);
  await loadState(true);
  toast(`Made ${folderLabel(j.path)}`);
  return j.path;
}

async function renameFolder(f) {
  const name = await ask({ title: 'Rename folder', value: f.split('/').pop(), ok: 'Rename' });
  if (!name) return;
  const j = await api('/api/folder/rename', { path: f, name });
  if (S.view.kind === 'folder' && S.view.key === f) S.view = { kind: 'folder', key: j.path };
  await loadState(true);
}

async function moveFolder(src, parent) {
  if (src === parent) return;
  const j = await api('/api/folder/move', { path: src, parent });
  await loadState(true);
  toast(`Moved folder to ${folderLabel(j.path)}`, { action: 'Undo', onAction: undo });
}

async function trashFolder(f) {
  const n = S.photos.filter(p => p.folder === f || p.folder.startsWith(f + '/')).length;
  const ok = await confirmBox({
    title: `Move “${f.split('/').pop()}” to the Trash?`,
    body: n ? `It has ${plural(n, 'photo')} in it. They go to the Trash too.` : 'It is empty.',
    ok: 'Move to Trash', danger: true,
  });
  if (!ok) return;
  await api('/api/folder/trash', { path: f });
  await loadState(true);
}

async function newAlbum(parent) {
  const name = await ask({ title: parent ? `New album inside “${parent}”` : 'New album', placeholder: 'Album name', ok: 'Create' });
  if (!name) return;
  await api('/api/album/create', { name, parent: parent || '' });
  if (parent) setOpen('a:' + parent, true);
  await loadState(true);
  const ids = targets();
  if (ids.length > 0 && !S.loupe && S.sel.size > 1) {
    await meta('addAlbum', { album: name }, ids);
    toast(`Added ${plural(ids.length, 'photo')} to ${name}`);
  }
}

async function setAlbumParent(a, parent) {
  await api('/api/album/parent', { name: a, parent });
  if (parent) setOpen('a:' + parent, true);
  await loadState(true);
  toast(parent ? `“${a}” is now inside “${parent}”` : `“${a}” is back at the top`, { action: 'Undo', onAction: undo });
}

async function setDrafts(a, on) {
  await api('/api/album/drafts', { name: a, on });
  await loadState(true);
  toast(on ? `Albums inside “${a}” are now post drafts` : `Albums inside “${a}” are plain albums again`, { action: 'Undo', onAction: undo });
}

async function usePost(a) {
  const n = S.photos.filter(p => inAlbum(p, a)).length;
  const par = albumParentOf(a);
  const ok = await confirmBox({
    title: `Use “${a}”?`,
    body: `${plural(n, 'photo')} get the tag posted, and the post moves from the drafts into ${par} / ${S.albumDrafts[par] || 'posted'}. ⌘Z puts it back.`,
    ok: 'Use this post',
  });
  if (!ok) return;
  await api('/api/album/use', { name: a });
  await loadState(true); pollPending();
  toast(`Used “${a}”: ${plural(n, 'photo')} tagged posted`, { action: 'Undo', onAction: undo });
}

async function unusePost(a) {
  await api('/api/album/unuse', { name: a });
  await loadState(true); pollPending();
  toast(`“${a}” is a draft again`, { action: 'Undo', onAction: undo });
}

function tagGroupPicker(t) {
  const cur = groupOf(t);
  picker({
    title: S.places.has(t) ? `Put ${t} inside…` : `Put #${t} inside…`,
    placeholder: S.places.has(t) ? 'Type a place, like Bay Area…' : 'Type a tag…',
    items: () => [
      { label: 'Nothing', value: '', state: cur ? '' : 'on' },
      ...tagSuggestions().map(([x]) => x)
        .filter(x => x !== t && !tagsInside(t).has(x) && S.places.has(x) === S.places.has(t))
        .map(x => ({ label: x, value: x, hint: S.tagGroups[x] ? 'holds ' + S.tagGroups[x].join(', ') : null, state: x === cur ? 'on' : '' })),
    ],
    create: q => S.places.has(t) ? `New place “${q}”` : `New tag “${q}”`,
    onPick: async it => {
      await api('/api/tag/group', { name: t, group: it.value });
      await loadState(true);
      toast(it.value ? `#${t} is now inside #${it.value}` : `#${t} is on its own again`, { action: 'Undo', onAction: undo });
    },
    note: h('span', null, h('kbd', null, '↵'), ' choose   ', h('kbd', null, 'esc'), ' close'),
  });
}

function albumParentPicker(a) {
  const fam = albumFamily(a);
  const cur = albumParentOf(a);
  picker({
    title: `Put “${a}” inside…`,
    placeholder: 'Type an album…',
    items: () => [
      { label: 'Nothing (top of the list)', value: '', state: cur ? '' : 'on' },
      ...albumTree().filter(([x]) => !fam.has(x)).map(([x]) => ({ label: x, value: x, sub: albumParentOf(x), state: x === cur ? 'on' : '' })),
    ],
    create: q => `New album “${q}”`,
    onPick: it => setAlbumParent(a, it.value),
    note: h('span', null, h('kbd', null, '↵'), ' choose   ', h('kbd', null, 'esc'), ' close'),
  });
}

async function renameAlbum(a) {
  const name = await ask({ title: 'Rename album', value: a, ok: 'Rename' });
  if (!name || name === a) return;
  await api('/api/album/rename', { name: a, new: name });
  if (isActive('album', a)) S.view = { kind: 'album', key: name };
  await loadState(true); pollPending();
}

async function albumToTag(a) {
  const n = S.photos.filter(p => p.albums.includes(a)).length;
  const ok = await confirmBox({
    title: `Turn the album “${a}” into a tag?`,
    body: `${plural(n, 'photo')} get the tag “${a}” and the album goes away. ⌘Z puts it back.`,
    ok: 'Turn into tag',
  });
  if (!ok) return;
  await api('/api/album/totag', { name: a });
  if (isActive('album', a)) S.view = { kind: 'tag', key: a };
  await loadState(true); pollPending();
  toast(`“${a}” is now a tag`);
}

async function deleteAlbum(a) {
  const ok = await confirmBox({
    title: `Delete the album “${a}”?`, body: 'The photos stay where they are. Only the album goes away.',
    ok: 'Delete album', danger: true,
  });
  if (!ok) return;
  await api('/api/album/delete', { name: a });
  await loadState(true); pollPending();
}

async function renameTag(t) {
  const name = await ask({ title: 'Rename tag', body: 'Use an existing tag name to merge the two.', value: t, ok: 'Rename' });
  if (!name || name === t) return;
  await api('/api/tag/rename', { name: t, new: name });
  if (isActive('tag', t)) S.view = { kind: 'tag', key: name };
  await loadState(true); pollPending();
}

async function deleteTag(t) {
  const ok = await confirmBox({ title: `Delete the tag “${t}”?`, body: 'It comes off every photo. The photos stay.', ok: 'Delete tag', danger: true });
  if (!ok) return;
  await api('/api/tag/delete', { name: t });
  await loadState(true); pollPending();
}

function addTagFilter(t, out) {
  S.tagFilter = S.tagFilter.filter(x => x !== t);
  S.tagExclude = S.tagExclude.filter(x => x !== t);
  (out ? S.tagExclude : S.tagFilter).push(t);
  recompute();
}
function flipTagFilter(t) { addTagFilter(t, S.tagFilter.includes(t)); }

function reveal() { if (S.focus) api('/api/reveal', { id: S.focus }); }
function openExternal() { if (S.focus) api('/api/open', { id: S.focus }); }

async function renamePhoto() {
  const p = S.byId.get(S.focus);
  if (!p) return;
  const name = await ask({ title: 'Rename photo', value: p.name, ok: 'Rename' });
  if (!name || name === p.name) return;
  await api('/api/rename', { id: p.id, name });
  await loadState(true);
}

function deleteKey() {
  const ids = targets();
  if (!ids.length) return;
  if (S.view.kind === 'share') { shareRemove(ids); return; }
  if (S.view.kind === 'album') {
    const a = S.view.key;
    const fam = albumFamily(a);
    const inner = [...new Set(ids.flatMap(id => S.byId.get(id).albums.filter(x => x !== a && fam.has(x))))];
    meta('removeAlbum', { album: a }, ids).then(() =>
      toast(`Removed from ${a}${inner.length ? ` (and ${inner.join(', ')})` : ''}`, { action: 'Undo', onAction: undo }));
  } else trashPhotos(ids);
}

function photoMenu() {
  const n = targets().length;
  return [
    { row: [1, 2, 3, 4, -1].map(r => ({
      label: r < 0 ? '✕' : r === 4 ? 'Hard as shit' : starText(r), cls: 'r' + r,
      title: r < 0 ? 'Reject (X)' : `${ratingLabel(r)} (${r})`,
      action: () => rateIds(r, targets()),
    })) },
    { label: 'Open big', kbd: 'Space', action: openLoupe },
    { label: 'Reveal in Finder', action: reveal },
    { label: 'Open in Preview', action: openExternal },
    { sep: true },
    { label: 'Rotate left', kbd: 'L', action: () => rotate(-1) },
    { label: 'Rotate right', kbd: 'R', action: () => rotate(1) },
    { label: 'Tag or place…', kbd: 'T', action: tagPicker },
    S.view.kind === 'screen' ? { label: `Put in ${S.view.key}`, kbd: 'A', action: screenAdd } : null,
    S.view.kind === 'screen' ? { label: 'Screened up to here', action: screenedUpToHere } : null,
    { label: 'Add to album…', kbd: S.view.kind === 'screen' ? null : 'A', action: albumPicker },
    { label: n > 1 ? `Copy ${n} photos` : 'Copy photo', kbd: '⌘C', action: () => copyPhotos(targets()) },
    { label: 'Share with friends…', kbd: 'S', action: sharePicker },
    { label: 'Move to folder…', kbd: 'M', action: movePicker },
    n === 1 ? { label: 'Rename…', action: renamePhoto } : null,
    { sep: true },
    S.view.kind === 'album' ? { label: `Remove from ${S.view.key}`, kbd: '⌫', action: deleteKey } : null,
    S.view.kind === 'share' ? { label: 'Take out of this gallery', kbd: '⌫', action: deleteKey } : null,
    { label: n > 1 ? `Move ${n} to Trash…` : 'Move to Trash…', danger: true, action: () => trashPhotos(targets()) },
  ].filter(Boolean);
}

/* ------------------------------------------------------------------ pickers (T, A, M) */

function picker({ title, placeholder, items, create, onPick, note }) {
  const input = h('input', { placeholder, autocomplete: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'plist' });
  let hi = 0, shown = [];
  const refresh = () => {
    const q = input.value.trim();
    const ql = q.toLowerCase();
    const all = items();
    shown = all.filter(it => !ql || it.label.toLowerCase().includes(ql) || (it.sub || '').toLowerCase().includes(ql));
    const sectioned = all.some(it => it.section);
    // in a list with sections the order stays put and the cursor starts on the best match instead
    if (ql && !sectioned) shown.sort((a, b) => b.label.toLowerCase().startsWith(ql) - a.label.toLowerCase().startsWith(ql));
    if (hi < 0) hi = Math.max(0, shown.findIndex(it => it.label.toLowerCase().startsWith(ql)));
    if (q && create && !all.some(it => it.label.toLowerCase() === ql)) {
      const made = create(q);
      for (const c of Array.isArray(made) ? made : [{ label: made }]) shown.push({ value: q, ...c, isNew: true });
    }
    hi = clamp(hi, 0, Math.max(0, shown.length - 1));
    let lastSection = null;
    const rows = [];
    shown.forEach((it, i) => {
      if (it.section && it.section !== lastSection && !it.isNew) rows.push(h('div', { class: 'phead' }, it.section));
      if (!it.isNew) lastSection = it.section;
      // indented under its parent when browsing; when typing, flat with "in <parent>"
      const indent = !ql && it.depth ? it.depth : 0;
      rows.push(h('div', {
        class: 'prow' + (i === hi ? ' hi' : '') + (it.isNew ? ' new' : ''), style: indent ? `padding-left:${8 + indent * 18}px` : null,
        onmousemove: () => { if (hi !== i) { hi = i; refresh(); } },
        onclick: e => pick(it, e.shiftKey),
      },
        h('span', { class: 'state ' + (it.state || '') }, it.state === 'on' ? '✓' : it.state === 'mixed' ? '–' : it.isNew ? '+' : ''),
        h('span', { class: 'plabel' }, it.label, it.note ? h('span', { class: 'psub' }, ' · ' + it.note) : null, it.sub && (ql || !it.depth) ? h('span', { class: 'psub' }, ' in ' + it.sub) : null),
        it.hint != null ? h('span', { class: 'phint' }, it.hint) : null));
    });
    put(list, ...rows);
    if (!shown.length) list.append(h('div', { class: 'pempty' }, 'Type a name'));
    const hiEl = list.querySelectorAll('.prow')[hi];
    // keep the section heading above the first row in view too
    const head = hiEl && hiEl.previousElementSibling && hiEl.previousElementSibling.classList.contains('phead') ? hiEl.previousElementSibling : null;
    if (head) head.scrollIntoView({ block: 'nearest' });
    if (hiEl) hiEl.scrollIntoView({ block: 'nearest' });
  };
  const pick = async (it, stay) => {
    if (!it) return;
    try { await onPick(it); } catch { return; }
    if (stay) { input.value = ''; refresh(); input.focus(); }
    else closeModal();
  };
  input.addEventListener('input', () => { hi = -1; refresh(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { hi = Math.min(hi + 1, shown.length - 1); refresh(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { hi = Math.max(hi - 1, 0); refresh(); e.preventDefault(); }
    else if (e.key === 'Enter') { pick(shown[hi], e.shiftKey); e.preventDefault(); }
    else if (e.key === 'Escape') { closeModal(); e.preventDefault(); }
    e.stopPropagation();
  });
  openModal(h('div', { class: 'picker' },
    h('div', { class: 'ptitle' }, title),
    input, list,
    h('div', { class: 'pfoot' }, note || h('span', null, h('kbd', null, '↵'), ' choose   ', h('kbd', null, '⇧↵'), ' choose and keep open   ', h('kbd', null, 'esc'), ' close'))));
  refresh();
  input.focus();
}

// T: tags and places in one list (places are tags underneath). A photo has one place:
// picking a place replaces the old one, picking the place it has takes it off.
function tagPicker() {
  const ids = targets();
  if (!ids.length) return;
  const placeN = new Map();
  for (const p of S.photos) for (const t of p.tags) if (S.places.has(t)) placeN.set(t, (placeN.get(t) || 0) + 1);
  picker({
    title: ids.length > 1 ? `Tags and place for ${plural(ids.length, 'photo')}` : 'Tags and place',
    placeholder: 'Type a tag or a place…',
    items: () => {
      const state = t => { const c = ids.filter(id => S.byId.get(id).tags.includes(t)).length; return c === ids.length ? 'on' : c ? 'mixed' : ''; };
      const n = new Map(tagSuggestions());
      for (const [t, c] of placeN) n.set(t, c);
      const none = ids.filter(id => !S.byId.get(id).tags.some(t => S.places.has(t))).length;
      // the same order for every photo, so rows never shift: the categories in their order, A to Z inside,
      // each group's members indented under it (usa › new york › brooklyn), then the tags without a category
      const catOf = new Map();
      for (const c of S.tagCategories) for (const t of c.tags) if (!catOf.has(t)) catOf.set(t, c.name);
      const all = new Set([...n.keys(), ...S.places]);
      const out = [], done = new Set();
      const add = (t, section, depth) => {
        if (done.has(t)) return;
        done.add(t);
        const place = S.places.has(t);
        out.push({ label: t, value: t, place, section, depth, sub: groupOf(t), hint: n.get(t) || null, state: state(t) });
        for (const m of [...(S.tagGroups[t] || [])].sort((a, b) => a.localeCompare(b)))
          if (all.has(m) && (catOf.get(m) || section) === section) add(m, section, depth + 1);
      };
      const sections = [...S.tagCategories.map(c => c.name), 'Other tags'];
      for (const sec of sections) {
        const mine = [...all].filter(t => (catOf.get(t) || 'Other tags') === sec).sort((a, b) => a.localeCompare(b));
        // start from the tags whose group isn't in this section
        for (const t of mine) { const g = groupOf(t); if (!g || !mine.includes(g)) add(t, sec, 0); }
        for (const t of mine) add(t, sec, 0);
        if (S.places.size && sec === (catOf.get([...S.places][0]) || 'Places'))
          out.push({ label: 'No place', value: '', place: true, section: sec, depth: 0, state: none === ids.length ? 'on' : none ? 'mixed' : '' });
      }
      return out;
    },
    create: q => [{ label: `New tag “${q}”` }, { label: `New place “${q}”`, place: true }],
    onPick: async it => {
      if (!it.place) return meta(it.state === 'on' ? 'removeTag' : 'addTag', { tag: it.value }, ids);
      // picking the one place every photo already has (and only that one) takes it off; otherwise it becomes their only place
      const onlyThis = it.value && it.state === 'on' && ids.every(id => S.byId.get(id).tags.filter(t => S.places.has(t)).length === 1);
      if (!it.value && it.state === 'on') return;
      await meta(onlyThis ? 'removeTag' : 'setPlace', onlyThis ? { tag: it.value } : { place: it.value }, ids);
      if (it.isNew || !S.places.has(it.value)) await loadState(true);
      else renderSidebar();
    },
  });
}

function categoryPicker(t) {
  picker({
    title: `Category for “${t}”`,
    placeholder: 'Type a category…',
    items: () => [
      ...S.tagCategories.map(c => ({ label: c.name, value: c.name, state: c.tags.includes(t) ? 'on' : '' })),
      { label: 'No category', value: '', state: S.tagCategories.some(c => c.tags.includes(t)) ? '' : 'on' },
    ],
    create: q => `New category “${q}”`,
    onPick: async it => {
      await api('/api/tag/category', { name: t, category: it.value });
      await loadState(true);
    },
    note: h('span', null, h('kbd', null, '↵'), ' choose   ', h('kbd', null, 'esc'), ' close'),
  });
}

function albumPicker() {
  const ids = targets();
  if (!ids.length) return;
  const c = counts();
  picker({
    title: ids.length > 1 ? `Albums for ${plural(ids.length, 'photo')}` : 'Albums',
    placeholder: 'Type an album…',
    items: () => albumTree().map(([a]) => {
      const n = ids.filter(id => S.byId.get(id).albums.includes(a)).length;
      return { label: a, value: a, sub: albumParentOf(a), hint: c.album.get(a) || 0, state: n === ids.length ? 'on' : n ? 'mixed' : '' };
    }),
    create: q => `New album “${q}”`,
    onPick: async it => {
      await meta(it.state === 'on' ? 'removeAlbum' : 'addAlbum', { album: it.value }, ids);
      if (it.isNew) await loadState(true);
    },
  });
}

function movePicker() {
  const ids = targets();
  if (!ids.length) return;
  const base = S.view.kind === 'folder' ? S.view.key : '';
  const c = counts();
  picker({
    title: `Move ${ids.length > 1 ? plural(ids.length, 'photo') : 'photo'} to…`,
    placeholder: 'Type a folder…',
    items: () => S.folders.map(f => ({ label: folderLabel(f), value: f, hint: f ? c.folder.get(f) || 0 : null })),
    create: q => `New folder “${q}” in ${folderLabel(base)}`,
    onPick: async it => {
      let folder = it.value;
      if (it.isNew) folder = (await api('/api/folder/create', { parent: base, name: it.value })).path;
      await movePhotos(ids, folder);
    },
    note: h('span', null, h('kbd', null, '↵'), ' move   ', h('kbd', null, 'esc'), ' close'),
  });
}

function tagFilterPicker(out) {
  const list = () => (out ? S.tagExclude : S.tagFilter);
  picker({
    title: out ? 'Hide photos tagged…' : 'Only show photos tagged…',
    placeholder: 'Type a tag…',
    items: () => filterTags().map(([t, n]) => ({ label: t, value: t, hint: n, state: list().includes(t) ? 'on' : '' })),
    onPick: it => {
      if (it.state === 'on') {
        S.tagFilter = S.tagFilter.filter(x => x !== it.value);
        S.tagExclude = S.tagExclude.filter(x => x !== it.value);
        recompute();
      } else addTagFilter(it.value, out);
    },
  });
}

/* ------------------------------------------------------------------ modals, menus, toasts */

function openModal(content, onKey, cls = '') {
  closeModal();
  const o = $('#overlay');
  o.className = cls;
  put(o, content);
  o.hidden = false;
  S.modal = { onKey };
  o.onmousedown = e => { if (e.target === o) closeModal(); };
}
function closeModal() {
  const o = $('#overlay');
  if (S.modal && S.modal.onClose) S.modal.onClose();
  o.hidden = true;
  o.className = '';
  put(o, );
  S.modal = null;
}

function ask({ title, body, value = '', placeholder = '', ok = 'OK' }) {
  return new Promise(resolve => {
    const input = h('input', { value, placeholder, autocomplete: 'off', spellcheck: 'false' });
    let done = false;
    const finish = v => { if (done) return; done = true; closeModal(); resolve(v); };
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') finish(input.value.trim() || null);
      if (e.key === 'Escape') finish(null);
      e.stopPropagation();
    });
    openModal(h('div', { class: 'dialog' },
      h('h2', null, title), body ? h('p', null, body) : null, input,
      h('div', { class: 'actions' },
        h('button', { class: 'btn', onclick: () => finish(null) }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: () => finish(input.value.trim() || null) }, ok))));
    S.modal.onClose = () => { if (!done) { done = true; resolve(null); } };
    input.focus();
    const dot = value.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 && /\.\w{2,4}$/.test(value) ? dot : value.length);
  });
}

function confirmBox({ title, body, ok = 'OK', danger }) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; closeModal(); resolve(v); };
    const okBtn = h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), onclick: () => finish(true) }, ok, ' ', h('kbd', null, '↵'));
    openModal(h('div', { class: 'dialog' },
      h('h2', null, title), body ? h('p', null, body) : null,
      h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => finish(false) }, 'Cancel'), okBtn)),
    e => {
      if (e.key === 'Enter') { finish(true); return true; }
      if (e.key === 'Escape') { finish(false); return true; }
      return true;
    });
    S.modal.onClose = () => { if (!done) { done = true; resolve(false); } };
    okBtn.focus();
  });
}

function showMenu(x, y, items) {
  const m = $('#menu');
  put(m, ...items.map(it => it.sep ? h('div', { class: 'msep' }) :
    it.row ? h('div', { class: 'mrow' }, it.row.map(b => h('button', { class: b.cls || '', title: b.title, onclick: () => { hideMenu(); b.action(); } }, b.label))) :
    h('div', { class: 'mi' + (it.danger ? ' danger' : ''), onclick: () => { hideMenu(); it.action(); } },
      h('span', null, it.label), it.kbd ? h('kbd', null, it.kbd) : null)));
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
}
function hideMenu() { $('#menu').hidden = true; }
window.addEventListener('mousedown', e => { if (!e.target.closest('#menu')) hideMenu(); });

function toast(msg, { error, action, onAction } = {}) {
  const el = h('div', { class: 'toast' + (error ? ' error' : '') }, h('span', null, msg),
    action ? h('button', { class: 'link', onclick: () => { el.remove(); onAction(); } }, action) : null);
  $('#toasts').append(el);
  setTimeout(() => el.classList.add('out'), error ? 6000 : 3500);
  setTimeout(() => el.remove(), error ? 6400 : 3900);
}

/* ------------------------------------------------------------------ info panel */

// Use the actual shooting sequence, independent of what a search or album shows.
// Store IDs so a confirmed name becomes available immediately on the next frame.
function shootNeighbors(photos) {
  const shoots = new Map(), neighbors = new Map();
  for (const p of photos) {
    if (!p.camera || !p.date || p.kind !== 'image') continue;
    const key = [p.folder, p.camera, p.date.slice(0, 10)].join('\n');
    if (!shoots.has(key)) shoots.set(key, []);
    shoots.get(key).push({ id: p.id, time: Date.parse(p.date + 'Z') });
  }
  for (const shots of shoots.values()) {
    shots.sort((a, b) => a.time - b.time);
    shots.forEach((p, i) => {
      const close = [];
      for (const step of [-1, 1, -2, 2]) {
        const other = shots[i + step];
        if (!other) continue;
        const seconds = (other.time - p.time) / 1000;
        if (Math.abs(seconds) <= 60) close.push({ id: other.id, seconds, step });
      }
      if (close.length) neighbors.set(p.id, close);
    });
  }
  return neighbors;
}

function nearbyNames(p) {
  const neighbors = S.shootNeighbors.get(p.id);
  // Only when someone is in the frame (a face, or Apple sees a person, even from behind).
  if (!neighbors || p.rating < 0 || !p.person) return [];
  const person = t => t !== 'family' && t !== 'people' && S.people.has(t);
  const present = [...p.tags, ...p.sugg];
  const skip = new Set([...present, ...(p.skipNearby || [])].map(t => t.toLowerCase()));
  const here = p.tags.filter(t => S.places.has(t));
  const choices = new Map();
  for (const { id, seconds, step } of neighbors) {
    const other = S.byId.get(id);
    if (!other || other.rating < 0) continue;
    if (here.length && other.tags.some(t => S.places.has(t)) && !here.some(t => other.tags.includes(t))) continue;
    for (const name of other.tags) {
      if (!person(name) || skip.has(name.toLowerCase())) continue;
      const match = choices.get(name) || { name, sides: 0, seconds, file: other.name };
      match.sides |= step < 0 ? 1 : 2;
      choices.set(name, match);
    }
  }
  // If someone is already named here, a second name needs support on both sides.
  // A photo-only name doesn't account for a face, so accepting it won't hide a second candidate.
  const singleSide = !present.some(t => person(t) && !p.skipNearby?.includes(t));
  return [...choices.values()].filter(m => m.sides === 3 || singleSide)
    .sort((a, b) => Number(b.sides === 3) - Number(a.sides === 3) || Math.abs(a.seconds) - Math.abs(b.seconds))
    .slice(0, 2);
}

function nearbyChips(p) {
  const matches = nearbyNames(p);
  if (!matches.length) return null;
  return h('div', { class: 'chips nearby' },
    h('span', { class: 'muted', title: 'Based on nearby shots. No face match required.' }, 'Nearby shots'),
    matches.map(({ name, seconds, file }) => {
      const when = seconds ? `${Math.abs(seconds)}s ${seconds < 0 ? 'earlier' : 'later'}` : 'same time';
      return h('span', { class: 'chip' },
        h('button', { title: `Tag this photo with ${name}. Tagged in ${file}, ${when}.`,
          onclick: () => meta('addTag', { tag: name }, [p.id]) }, '+ ' + name),
        h('button', { title: 'Dismiss ' + name, onclick: async () => {
          await api('/api/suggest/skipNearby', { ids: [p.id], tag: name });
          await loadState(true);
        } }, '×'));
    }));
}

// Everyday browsing only asks about names. Scene suggestions are already searchable.
// The review view and Last import show every suggestion, so new photos can be checked as they come in.
const showsAllSugg = () => S.view.kind === 'suggest' || S.view.kind === 'batch';
// A suggestion covered by a more specific one is hidden: "people" next to a name, "transit" next to bart.
// Keeping the specific one makes the photo count under the broader one anyway; drop it and the broader one shows again.
function coveredSugg(p, t) {
  return [...p.sugg, ...p.tags].some(x => x !== t && ((t === 'people' && S.people.has(x)) || tagsInside(t).has(x)));
}
function shownSuggestions(p) {
  return (showsAllSugg() ? p.sugg : p.sugg.filter(t => S.people.has(t))).filter(t => !coveredSugg(p, t));
}

function suggField(ps) {
  const count = new Map();
  for (const p of ps) for (const t of shownSuggestions(p)) count.set(t, (count.get(t) || 0) + 1);
  if (!count.size) return null;
  const ids = ps.filter(p => shownSuggestions(p).length).map(p => p.id);
  return h('div', { class: 'field' }, h('label', null, 'Suggested'), h('div', { class: 'chips' },
    [...count].map(([t, n]) => suggChip(ids.filter(i => S.byId.get(i).sugg.includes(t)), t, ps.length > 1 ? h('small', null, ` ${n}`) : null)),
    h('button', { class: 'btn small', onclick: () => keepSugg(ids) }, 'Keep  ', h('kbd', null, 'K'))));
}

// a suggested tag: click it to keep it, click its × to drop it
function suggChip(ids, t, extra) {
  const quiet = e => e.preventDefault();
  return h('span', { class: 'chip sugg', title: `Click to keep ${t}. × drops it. K keeps all shown, D drops all`, onmousedown: quiet, onclick: () => keepOneSugg(ids, t) },
    t, extra || null, h('button', { title: 'Drop ' + t, onmousedown: quiet, onclick: e => { e.stopPropagation(); dropSugg(ids, t); } }, '×'));
}
async function keepOneSugg(ids, t) {
  if (S.view.kind === 'suggest') ids.forEach(i => S.keep.add(i));
  await api('/api/suggest/keep', { ids, tags: [t] });
  await loadState(true); pollPending();
  toast(`Kept ${t} on ${plural(ids.length, 'photo')}`);
}

// in the review view with + tag filters on, K and D act on just those tags
function suggFocus() {
  if (!showsAllSugg()) return [...S.people];
  if (S.view.kind === 'batch') return null;
  return S.tagFilter.length ? S.tagFilter : null;
}

// outside the tag guesser's review, K and D also answer the names from nearby shots
function nearbyPairs(ids) {
  if (S.view.kind === 'suggest') return [];
  return ids.flatMap(i => nearbyNames(S.byId.get(i)).map(m => [i, m.name]));
}

async function keepSugg(ids = targets()) {
  const only = suggFocus();
  const near = nearbyPairs(ids);
  const photos = new Set(near.map(([i]) => i));
  ids = ids.filter(i => S.byId.get(i).sugg.some(t => !only || only.includes(t)));
  if (!ids.length && !near.length) { toast('No suggested tags here'); return; }
  const id = S.focus;
  if (S.view.kind === 'suggest') ids.forEach(i => S.keep.add(i));
  if (ids.length) {
    await api('/api/suggest/keep', { ids, tags: only });
    ids.forEach(i => photos.add(i));
  }
  const byName = new Map();
  for (const [i, name] of near) byName.set(name, [...(byName.get(name) || []), i]);
  for (const [name, ns] of byName) await meta('addTag', { tag: name }, ns);
  await loadState(true); pollPending();
  toast(`Kept suggested tags on ${plural(photos.size, 'photo')}`);
  if (S.loupe && S.view.kind === 'suggest' && S.pos.get(id) === S.focusIdx) next(1);
}

async function dropSugg(ids = targets(), tag) {
  const only = tag ? null : suggFocus();
  const near = tag ? [] : nearbyPairs(ids);
  ids = ids.filter(i => S.byId.get(i).sugg.some(t => !only || only.includes(t)));
  if (!ids.length && !near.length) { toast('No suggested tags here'); return; }
  const id = S.focus;
  if (S.view.kind === 'suggest') ids.forEach(i => S.keep.add(i));
  if (ids.length) await api('/api/suggest/drop', { ids, tag, tags: only });
  if (near.length) await api('/api/suggest/skipNearby', { pairs: near });
  await loadState(true);
  if (!tag && S.loupe && S.view.kind === 'suggest' && S.pos.get(id) === S.focusIdx) next(1);
}

async function runSuggest(folders) {
  const r = await api('/api/suggest/run', { folders });
  toast(`Looking at ${plural(r.total, 'photo')}…`);
  const j = await waitJob();
  await loadState(true);
  if (j.status === 'done') {
    toast(j.message);
    if (j.result && j.result.count) setView({ kind: 'suggest', key: '' });
  } else toast(j.message || 'Something went wrong');
}

function ratingButtons(p, setRating) {
  return ratings.map(r => h('button', {
    class: (r === 4 ? 'hard-btn' : 'star') + (p.rating >= r ? ' on' : ''), title: `${ratingLabel(r)} (${r})`,
    'aria-label': ratingLabel(r), 'aria-pressed': String(p.rating === r),
    onclick: () => setRating(p.rating === r ? 0 : r),
  }, r === 4 ? topRating : '★'));
}

function renderInfo() {
  const el = $('#info');
  // the panel is the same in the grid and the big view, so nothing moves when a photo goes big
  document.body.classList.toggle('no-info', !S.info);
  document.body.classList.toggle('loupe-info', !!(S.loupe && S.info));
  if (!S.info) return;
  const ids = targets();
  if (!ids.length) { put(el, h('div', { class: 'muted pad' }, 'Nothing selected')); return; }
  if (ids.length > 1) {
    const ps = ids.map(id => S.byId.get(id));
    const tagCount = new Map();
    for (const p of ps) for (const t of p.tags) tagCount.set(t, (tagCount.get(t) || 0) + 1);
    const byRating = [...ratings].reverse().concat(-1).map(r => [r, ps.filter(p => p.rating === r).length]).filter(x => x[1]);
    put(el, h('div', { class: 'pad' },
      h('h3', null, plural(ids.length, 'photo') + ' selected'),
      byRating.length ? h('p', { class: 'muted' }, byRating.map(([r, n]) => `${n} ${r < 0 ? 'rejected' : ratingText(r)}`).join(' · ')) : null,
      placeField(ps),
      h('div', { class: 'field' }, h('label', null, 'Tags'), h('div', { class: 'chips' },
        [...tagCount].filter(([t]) => !S.places.has(t) && !markerTags(ps).has(t)).map(([t, n]) => h('span', { class: 'chip' + (n < ids.length ? ' partial' : '') }, t, n < ids.length ? h('small', null, ` ${n}`) : null)),
        h('button', { class: 'btn ghost small', onclick: tagPicker }, '+ Tag  T'))),
      seriesMarkers(ps),
      suggField(ps),
      h('div', { class: 'btn-col' },
        h('button', { class: 'btn', onclick: albumPicker }, 'Add to album…  ', h('kbd', null, 'A')),
        h('button', { class: 'btn', onclick: movePicker }, 'Move to folder…  ', h('kbd', null, 'M')))));
    return;
  }
  const p = S.byId.get(ids[0]);
  const d = p.date ? new Date(p.date) : null;
  put(el, h('div', { class: 'pad' },
    h('div', { class: 'info-thumb', onclick: () => !S.loupe && openLoupe() }, h('img', { src: thumbUrl(p), alt: '' })),
    h('h3', { class: 'fname', title: p.name + ' (click to rename)', onclick: renamePhoto }, p.name),
    h('button', { class: 'link folder-link', title: folderLabel(p.folder), onclick: () => setView({ kind: 'folder', key: p.folder }) }, folderLabel(p.folder)),
    h('div', { class: 'day-row' }, d && S.view.kind !== 'day' ? h('button', { class: 'link', onclick: () => showDay(p) },
      'See all from ' + dayLabel(photoDay(p))) : d ? null : h('span', { class: 'muted' }, 'No date')),
    h('div', { class: 'stars-row r' + Math.max(p.rating, 0) },
      ratingButtons(p, value => meta('rate', { value }, [p.id])),
      h('button', { class: 'rej-btn' + (p.rating < 0 ? ' on' : ''), title: 'Reject (X)', onclick: () => meta('reject', {}, [p.id]) }, '✕')),
    placeField([p]),
    h('div', { class: 'field' }, h('label', null, 'Tags'), h('div', { class: 'chips' },
      p.tags.filter(t => !S.places.has(t) && !markerTags([p]).has(t)).map(t => h('span', { class: 'chip' }, t, h('button', { title: 'Remove', onclick: () => meta('removeTag', { tag: t }, [p.id]) }, '×'))),
      h('button', { class: 'btn ghost small', onclick: tagPicker }, '+ Tag  T'))),
    seriesMarkers([p]),
    suggField([p]),
    nearbyChips(p),
    detectedField(p),
    h('div', { class: 'field' }, h('label', null, 'Albums'), h('div', { class: 'chips' },
      p.albums.map(a => h('span', { class: 'chip album', title: albumLabel(a) }, h('span', { class: 'clk', onclick: () => setView({ kind: 'album', key: a }) }, a),
        h('button', { title: 'Remove from album', onclick: () => meta('removeAlbum', { album: a }, [p.id]) }, '×'))),
      h('button', { class: 'btn ghost small', onclick: albumPicker }, '+ Album  A'))),
    shareField(p),
    h('dl', { class: 'facts' },
      d ? [h('dt', null, photoDay(p) === p.date.slice(0, 10) ? 'Taken' : 'Camera date'), h('dd', null, d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))] : null,
      p.camera ? [h('dt', null, 'Camera'), h('dd', null, p.camera)] : null,
      p.w ? [h('dt', null, 'Size'), h('dd', null, `${p.w} × ${p.h}${p.crop ? ' (cropped)' : ''}`)] : null,
      p.exp ? [h('dt', null, 'Light'), h('dd', null, `${expLabel(p.exp)} (B takes it off)`)] : null),
    h('div', { class: 'btn-col' },
      h('button', { class: 'btn', onclick: reveal }, 'Reveal in Finder'),
      h('button', { class: 'btn', onclick: openExternal }, 'Open in Preview'))));
}

function placeField(ps) {
  const n = new Map();
  for (const p of ps) for (const t of p.tags) if (S.places.has(t)) n.set(t, (n.get(t) || 0) + 1);
  const ids = ps.map(p => p.id);
  const two = ps.length === 1 && n.size > 1;
  return h('div', { class: 'field' }, h('label', null, 'Place'), h('div', { class: 'chips' },
    [...n].map(([t, c]) => h('span', { class: 'chip place' + (c < ps.length ? ' partial' : '') },
      h('span', { class: 'clk', onclick: () => setView({ kind: 'tag', key: t }) }, t),
      groupOf(t) ? h('small', null, ' · ' + groupOf(t)) : null,
      c < ps.length ? h('small', null, ` ${c}`) : null,
      h('button', { title: 'Remove place', onclick: () => meta('removeTag', { tag: t }, ids) }, '×'))),
    h('button', { class: 'btn ghost small', onclick: tagPicker }, (n.size ? 'Change' : '+ Place') + '  T')),
    two ? h('div', { class: 'muted' }, 'Two places: press T and pick the one to keep') : null);
}

const MARKERS = [['graffiti', 'mine', 'Mine'], ['transit', 'bart', 'BART'], ['transit', 'bus', 'Bus'], ['transit', 'caltrain', 'Caltrain']];
const markerShown = (parent, child, photos) => S.tagGroups[parent]?.includes(child) && photos.every(p => hasTag(p, parent));
// tags that already show as a ✓ marker button, so their plain chip is left out
const markerTags = photos => new Set(MARKERS.filter(([parent, child]) => markerShown(parent, child, photos)).map(m => m[1]));

function seriesMarkers(photos) {
  return MARKERS.map(([parent, child, label]) => {
    if (!markerShown(parent, child, photos)) return null;
    const marked = photos.every(p => p.tags.includes(child));
    return h('button', { class: 'btn small marker', 'aria-pressed': String(marked),
      title: parent === 'graffiti' ? 'I made this graffiti' : `This is ${label}`,
      onclick: () => meta(marked ? 'removeTag' : 'addTag', { tag: child }, photos.map(p => p.id)),
    }, (marked ? '✓ ' : '+ ') + label);
  }).filter(Boolean);
}

function detectedField(p) {
  const shown = shownSuggestions(p);
  const terms = [...new Set([...(p.visual || []), ...p.sugg])].filter(t => !p.tags.includes(t) && !shown.includes(t) && !coveredSugg(p, t));
  if (!terms.length) return null;
  return h('div', { class: 'field muted' },
    h('label', { title: 'Automatic matches are searchable without saving tags' }, 'Detected on this Mac'),
    terms.map((term, i) => h('span', null, i ? ' · ' : '', term,
      S.explore.has(term) ? h('button', { class: 'link', title: 'Remove this match', onclick: async () => {
        await api('/api/teach/check', { tag: term, no: [p.id] });
        await loadState(true);
      } }, ' ×') : null)));
}

/* ------------------------------------------------------------------ loupe (big view), crop, zoom */

function openLoupe() {
  if (!S.focus && S.list.length) setFocus(S.list[0]);
  if (!S.focus) return;
  S.loupe = true; S.mode = null;
  renderInfo();
  buildLoupe();
  renderLoupe();
}
function closeLoupe() {
  if (S.focus) markSeen(S.focus);
  S.loupe = false; S.mode = null; S.rot = null;
  $('#loupe').hidden = true;
  put($('#loupe'), );
  S.sel = new Set([S.focus]); S.selBase = new Set(); S.anchor = S.focus;
  paintSel(); scrollToFocus(); renderInfo();
}
function next(d) {
  const i = S.pos.get(S.focus);
  if (i == null) return;
  const j = clamp(i + d, 0, S.list.length - 1);
  if (j !== i) setFocus(S.list[j]);
}

function buildLoupe() {
  const L = $('#loupe');
  L.hidden = false;
  put(L, 
    h('div', { class: 'lp-top' },
      h('div', { class: 'lp-name' }),
      h('button', { class: 'btn small lp-location', onclick: () => openLocation(true) }),
      h('div', { class: 'lp-pos' }),
      h('button', { class: 'lp-close', title: 'Back to grid (Esc)', onclick: closeLoupe }, '×')),
    h('div', { class: 'lp-stage' },
      h('div', { class: 'lp-frame' }, h('img', { class: 'lp-img', alt: '', draggable: 'false' })),
      h('div', { class: 'lp-zoom', hidden: true }),
      h('div', { class: 'lp-nav prev', onclick: () => next(-1) }),
      h('div', { class: 'lp-nav nextz', onclick: () => next(1) })),
    h('div', { class: 'lp-strip' }),
    h('div', { class: 'lp-bottom' }));
}

function stageSize() {
  const st = $('.lp-stage');
  return st ? { w: st.clientWidth - 48, h: st.clientHeight - 24 } : { w: 1, h: 1 };
}

function fitFrame(w, h) {
  const fr = $('.lp-frame');
  if (!fr || !S.loupe || !w || !h) return;
  const { w: sw, h: sh } = stageSize();
  const s = Math.min(sw / w, sh / h);
  fr.style.width = Math.round(w * s) + 'px';
  fr.style.height = Math.round(h * s) + 'px';
}

function renderLoupe() {
  const p = S.byId.get(S.focus);
  if (!p) { closeLoupe(); return; }
  if ($('#loupe').hidden || !$('.lp-stage')) buildLoupe();
  const i = S.pos.get(p.id);
  put($('.lp-name'), h('b', null, p.name), h('span', null, '  ' + folderLabel(p.folder)));
  $('.lp-pos').textContent = i != null ? `${i + 1} / ${S.list.length}` : '';
  const location = $('.lp-location');
  location.hidden = S.view.kind !== 'batch' || S.mode === 'crop';
  location.textContent = 'Current location · ' + (S.currentLocation || 'Off');
  const crop = S.mode === 'crop';
  const img = $('.lp-img');
  const key = crop ? 'full:' + p.id + p.tk : p.id + p.tk;
  const fw = crop ? p.fw : p.w, fh = crop ? p.fh : p.h;
  if (img.dataset.key !== key) {
    const samePhoto = img.dataset.id === p.id;
    img.dataset.key = key; img.dataset.id = p.id;
    const url = crop ? fullUrl(p) : previewUrl(p);
    if (!samePhoto) {
      S.rot = null;
      img.style.transform = '';
      img.src = thumbUrl(p);
      if (fw && fh) fitFrame(fw, fh);
    }
    swapAfterTurn(img, url, () => img.dataset.key === key, pre => {
      S.rot = null;
      fitFrame(fw || pre.naturalWidth, fh || pre.naturalHeight);
    });
  } else if (!S.rot && fw && fh) fitFrame(fw, fh);
  // warm up neighbours so arrow keys feel instant
  for (const d of [1, -1, 2]) {
    const n = S.byId.get(S.list[(i ?? 0) + d]);
    if (n) new Image().src = previewUrl(n);
  }
  renderStrip(i ?? 0, crop);
  const bottom = $('.lp-bottom');
  if (crop) { renderCropBar(bottom); return; }
  const suggestions = shownSuggestions(p);
  const panel = panelShown();
  bottom.classList.toggle('full', !panel);
  put(bottom, panel ? null : h('div', { class: 'lp-row' },
    h('div', { class: 'lp-stars r' + Math.max(p.rating, 0) },
      ratingButtons(p, rate),
      h('button', { class: 'rej-btn' + (p.rating < 0 ? ' on' : ''), onclick: reject, title: 'Reject (X)' }, '✕')),
    h('div', { class: 'chips' },
      p.tags.filter(t => S.places.has(t)).map(t => h('span', { class: 'chip place' }, t)),
      p.tags.filter(t => !S.places.has(t) && !markerTags([p]).has(t)).map(t => h('span', { class: 'chip' }, t)),
      ...seriesMarkers([p]),
      suggestions.map(t => suggChip([p.id], t)),
      nearbyChips(p),
      p.albums.map(a => h('span', { class: 'chip album' }, a)),
      p.exp ? h('span', { class: 'chip light', title: 'B takes it off, ⇧B brighter still' }, '☀ ' + expLabel(p.exp)) : null,
      p.kind === 'video' ? h('span', { class: 'chip warn' }, 'Video · search (F) “Open in Preview” to play it') : null)),
    h('div', { class: 'lp-hints' },
      h('label', { class: 'auto' }, h('input', {
        type: 'checkbox', checked: S.autoAdvance || null,
        onchange: e => { S.autoAdvance = e.target.checked; store.set('autoAdvance', S.autoAdvance); e.target.blur(); },
      }), ' go to next after rating'),
      hint('←→', 'next'), hint('1 2 3', 'stars'), hint('4', topRating), hint('X', 'reject'), hint('L R', 'rotate'),
      hint('T', 'tag or place'), hint('A', 'album'), hint('C', 'crop'), hint('B', 'brighten'), hint('Z', 'zoom'), hint('V', 'compare'), hint('Esc', 'grid'),
      suggestions.length || nearbyPairs([p.id]).length ? [hint('K', 'keep suggested'), hint('D', 'drop')] : null));
}
const hint = (k, t) => h('span', null, h('kbd', null, k), ' ', t);

// the photos around this one, under the big photo; click one to jump there
function renderStrip(i, hide) {
  const st = $('.lp-strip');
  if (!st) return;
  st.hidden = hide || S.list.length < 2;
  if (st.hidden) return;
  const n = Math.max(3, Math.floor((st.clientWidth || innerWidth) / 54));
  const from = clamp(i - Math.floor(n / 2), 0, Math.max(0, S.list.length - n));
  put(st, S.list.slice(from, from + n).map(id => {
    const p = S.byId.get(id);
    return h('button', {
      class: 'lp-th' + (id === S.focus ? ' on' : '') + (p.rating < 0 ? ' rej' : ''), onmousedown: e => e.preventDefault(),
      title: p.name + (p.rating > 0 ? ' · ' + ratingLabel(p.rating) : p.rating < 0 ? ' · rejected' : ''),
      onclick: () => setFocus(id),
    }, h('img', { src: thumbUrl(p), alt: '', draggable: 'false', loading: 'lazy' }),
      p.rating > 0 ? h('span', { class: 'th-r r' + p.rating }) : null);
  }));
}

/* ------------------------------------------------------------------ compare (V)
   Two to four photos side by side. ← → picks one, 1 2 3 4 rate it, X rejects it.
   Started from one photo, a reject brings in the next shot, so you can walk a burst keeping the best. */
function openCompare() {
  let ids = targets();
  let walk = false;
  if (S.loupe || ids.length < 2) {
    const i = S.pos.get(S.focus);
    if (i == null) return;
    ids = S.list.slice(i, i + 2);
    walk = true;
  }
  if (ids.length < 2) return toast('Pick two or more photos to compare (⇧ + arrows), or stand on one that has a next one');
  if (S.loupe) closeLoupe();
  S.compare = { ids: ids.slice(0, 4), active: 0, walk, from: S.view };
  syncCompareFocus();
  renderCompare();
}
function closeCompare(open) {
  const c = S.compare;
  if (!c) return;
  S.compare = null;
  $('#compare').hidden = true;
  put($('#compare'));
  const id = c.ids[c.active];
  if (id && S.pos.has(id)) { setFocus(id); if (open) openLoupe(); }
}
function syncCompareFocus() {
  const id = S.compare.ids[S.compare.active];
  S.focus = id; S.sel = new Set([id]); S.selBase = new Set(); S.anchor = id;
  S.focusIdx = S.pos.get(id) ?? S.focusIdx;
}
function renderCompare() {
  const c = S.compare, el = $('#compare');
  if (!c) return;
  c.ids = c.ids.filter(id => S.byId.has(id));
  if (c.ids.length < 1) return closeCompare();
  c.active = clamp(c.active, 0, c.ids.length - 1);
  el.hidden = false;
  put(el,
    h('div', { class: 'cmp-top' },
      h('b', null, 'Compare'),
      h('span', { class: 'muted' }, c.walk ? ' · rejecting one brings in the next shot' : ` · ${c.ids.length} photos`),
      h('span', { class: 'grow' }),
      h('button', { class: 'lp-close', title: 'Back (Esc)', onclick: () => closeCompare() }, '×')),
    h('div', { class: 'cmp-panes' }, c.ids.map((id, i) => {
      const p = S.byId.get(id);
      return h('div', { class: 'cmp-pane' + (i === c.active ? ' on' : '') + (p.rating < 0 ? ' rej' : ''), onclick: () => { c.active = i; syncCompareFocus(); renderCompare(); },
        ondblclick: () => { c.active = i; closeCompare(true); } },
        h('div', { class: 'cmp-img' }, h('img', { src: previewUrl(p), alt: '', draggable: 'false' })),
        h('div', { class: 'cmp-info' },
          h('span', { class: 'cmp-name' }, p.name),
          p.rating === 4 ? hardLabel() : p.rating > 0 ? h('span', { class: 'stars r' + p.rating }, starText(p.rating)) : p.rating < 0 ? h('span', { class: 'x' }, '✕ rejected') : h('span', { class: 'muted' }, 'no stars')));
    })),
    h('div', { class: 'lp-hints cmp-hints' },
      hint('←→', 'pick'), hint('1 2 3', 'stars'), hint('4', topRating), hint('X', c.walk ? 'reject · next shot' : 'reject'),
      hint('T', 'tag or place'), hint('↵', 'open big'), hint('Esc', 'back')));
}
async function compareReject() {
  const c = S.compare;
  const id = c.ids[c.active];
  const was = S.byId.get(id).rating;
  await meta('reject', {}, [id]);
  if (!S.compare || !c.walk || was < 0) return renderCompare();
  // bring in the next shot after the ones on screen
  const last = Math.max(...c.ids.map(x => S.pos.get(x) ?? -1));
  const nextId = S.list.slice(last + 1).find(x => S.byId.get(x).rating >= 0);
  if (nextId) c.ids[c.active] = nextId;
  else c.ids.splice(c.active, 1);
  if (c.ids.length < 2 && !nextId) toast('That was the last one');
  syncCompareFocus();
  renderCompare();
}
function compareKey(e) {
  const c = S.compare, k = e.key;
  const dm = /^(?:Digit|Numpad)(\d)$/.exec(e.code);
  if (e.metaKey || e.ctrlKey) {
    if (k === 'z' || k === 'Z') { e.preventDefault(); undo(); }
    return;
  }
  if (k === 'Escape' || k === 'v' || k === 'V') { e.preventDefault(); closeCompare(); return; }
  if (k === 'ArrowLeft' || k === 'ArrowRight') {
    e.preventDefault();
    c.active = clamp(c.active + (k === 'ArrowLeft' ? -1 : 1), 0, c.ids.length - 1);
    syncCompareFocus(); renderCompare(); return;
  }
  if (k === 'Enter' || k === ' ') { e.preventDefault(); closeCompare(true); return; }
  if (k === 'x' || k === 'X') { e.preventDefault(); compareReject(); return; }
  if (dm && (dm[1] === '0' || ratings.includes(+dm[1]))) { e.preventDefault(); rateIds(+dm[1] || 0, [c.ids[c.active]]); return; }
  if (movedKey(e)) { e.preventDefault(); return; }
  const other = { t: tagPicker, T: tagPicker, A: albumPicker, a: albumKey, s: sharePicker, S: sharePicker, l: () => rotate(-1), L: () => rotate(-1), r: () => rotate(1), R: () => rotate(1), b: () => brighten(e), B: () => brighten(e) }[k];
  if (other) { e.preventDefault(); other(); }
}

function loupeRotate(dir) {
  const p = S.byId.get(S.focus);
  const img = $('.lp-img');
  if (!p || !img || S.mode) return;
  const deg = ((S.rot && S.rot.id === p.id) ? S.rot.deg : 0) + dir * 90;
  S.rot = { id: p.id, deg };
  const fr = $('.lp-frame');
  const w = fr.clientWidth, hh = fr.clientHeight;
  const { w: sw, h: sh } = stageSize();
  // turned sideways the picture is hh wide and w tall; scale it to exactly the size
  // the turned photo will have, so swapping in the new file doesn't jump
  const scale = deg % 180 !== 0 ? Math.min(sw / hh, sh / w) : 1;
  img.dataset.turnAt = performance.now();
  img.style.transform = `rotate(${deg}deg) scale(${scale})`;
}

/* crop */
const RATIOS = [
  { label: 'Free', r: null }, { label: 'Original', r: 'orig' }, { label: '1:1', r: 1 },
  { label: '4:5', r: 4 / 5 }, { label: '3:2', r: 3 / 2 }, { label: '16:9', r: 16 / 9 },
];
let CROP = null;

function startCrop() {
  const p = S.byId.get(S.focus);
  if (!p) return;
  if (!p.canCrop) return toast("This kind of file can't be cropped here");
  if (!S.loupe) openLoupe();
  S.mode = 'crop';
  CROP = { rect: p.crop ? [...p.crop] : [0, 0, 1, 1], ratio: null, flip: false };
  renderLoupe();
  const fr = $('.lp-frame');
  const box = h('div', { class: 'crop-box' },
    ...['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map(k => h('div', { class: 'ch ' + k, 'data-h': k })),
    h('div', { class: 'grid3' }));
  box.dataset.h = 'move';
  fr.append(...['t', 'b', 'l', 'r'].map(k => h('div', { class: 'shade ' + k })), box);
  paintCrop();
  box.addEventListener('pointerdown', e => {
    const hnd = e.target.dataset.h || 'move';
    const r0 = [...CROP.rect];
    const fw = fr.clientWidth, fh = fr.clientHeight;
    const sx = e.clientX, sy = e.clientY;
    box.setPointerCapture(e.pointerId);
    const move = ev => {
      CROP.rect = dragCrop(hnd, r0, (ev.clientX - sx) / fw, (ev.clientY - sy) / fh);
      paintCrop();
    };
    const up = () => { box.removeEventListener('pointermove', move); box.removeEventListener('pointerup', up); };
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', up);
    e.preventDefault();
    e.stopPropagation();
  });
}

function cropRatio() {
  const p = S.byId.get(S.focus);
  if (!CROP.ratio) return null;
  let r = CROP.ratio === 'orig' ? p.fw / p.fh : CROP.ratio;
  if (CROP.flip) r = 1 / r;
  return r * p.fh / p.fw; // in normalised units: width / height
}

function dragCrop(hd, r0, dx, dy) {
  let [x0, y0, x1, y1] = r0;
  const R = cropRatio();
  if (hd === 'move') {
    const w = x1 - x0, hh = y1 - y0;
    x0 = clamp(x0 + dx, 0, 1 - w); y0 = clamp(y0 + dy, 0, 1 - hh);
    return [x0, y0, x0 + w, y0 + hh];
  }
  const m = 0.03;
  if (hd.includes('w')) x0 = clamp(x0 + dx, 0, x1 - m);
  if (hd.includes('e')) x1 = clamp(x1 + dx, x0 + m, 1);
  if (hd.includes('n')) y0 = clamp(y0 + dy, 0, y1 - m);
  if (hd.includes('s')) y1 = clamp(y1 + dy, y0 + m, 1);
  return R ? applyRatio([x0, y0, x1, y1], R, hd, r0) : [x0, y0, x1, y1];
}

function applyRatio(r, R, hd, r0) {
  let [x0, y0, x1, y1] = r;
  const o = r0 || r;
  const ax = hd.includes('w') ? o[2] : hd.includes('e') ? o[0] : (o[0] + o[2]) / 2;
  const ay = hd.includes('n') ? o[3] : hd.includes('s') ? o[1] : (o[1] + o[3]) / 2;
  let w = x1 - x0, hh = y1 - y0;
  if (hd === 'n' || hd === 's') w = hh * R; else hh = w / R;
  const maxW = hd.includes('w') ? ax : hd.includes('e') ? 1 - ax : 2 * Math.min(ax, 1 - ax);
  const maxH = hd.includes('n') ? ay : hd.includes('s') ? 1 - ay : 2 * Math.min(ay, 1 - ay);
  const k = Math.min(1, maxW / w, maxH / hh);
  w *= k; hh *= k;
  x0 = hd.includes('w') ? ax - w : hd.includes('e') ? ax : ax - w / 2;
  y0 = hd.includes('n') ? ay - hh : hd.includes('s') ? ay : ay - hh / 2;
  return [x0, y0, x0 + w, y0 + hh];
}

function setRatio(i) {
  const pr = RATIOS[i];
  if (!pr) return;
  CROP.ratio = pr.r;
  const R = cropRatio();
  if (R) {
    const [x0, y0, x1, y1] = CROP.rect;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    let w = 1, hh = 1 / R;
    if (hh > 1) { hh = 1; w = R; }
    const nx = clamp(cx - w / 2, 0, 1 - w), ny = clamp(cy - hh / 2, 0, 1 - hh);
    CROP.rect = [nx, ny, nx + w, ny + hh];
  }
  paintCrop();
  renderCropBar($('.lp-bottom'));
}

function paintCrop() {
  const box = $('.crop-box');
  if (!box) return;
  const [x0, y0, x1, y1] = CROP.rect;
  const pc = v => v * 100 + '%';
  Object.assign(box.style, { left: pc(x0), top: pc(y0), width: pc(x1 - x0), height: pc(y1 - y0) });
  Object.assign($('.shade.t').style, { left: 0, right: 0, top: 0, height: pc(y0) });
  Object.assign($('.shade.b').style, { left: 0, right: 0, bottom: 0, height: pc(1 - y1) });
  Object.assign($('.shade.l').style, { left: 0, top: pc(y0), width: pc(x0), height: pc(y1 - y0) });
  Object.assign($('.shade.r').style, { right: 0, top: pc(y0), width: pc(1 - x1), height: pc(y1 - y0) });
}

function renderCropBar(bottom) {
  put(bottom, h('div', { class: 'crop-bar' },
    h('div', { class: 'seg' }, RATIOS.map((r, i) => h('button', {
      class: CROP.ratio === r.r ? 'on' : '', onclick: () => setRatio(i), title: `Press ${i + 1}`,
    }, r.label, h('small', null, ' ' + (i + 1))))),
    h('button', { class: 'btn small', onclick: () => { CROP.flip = !CROP.flip; setRatio(RATIOS.findIndex(r => r.r === CROP.ratio)); }, title: 'Swap portrait / landscape (X)' }, '⇄ X'),
    h('button', { class: 'btn small', onclick: () => { CROP.rect = [0, 0, 1, 1]; CROP.ratio = null; paintCrop(); renderCropBar(bottom); } }, 'Reset ⌫'),
    h('span', { class: 'grow' }),
    h('button', { class: 'btn', onclick: endCrop }, 'Cancel  ', h('kbd', null, 'Esc')),
    h('button', { class: 'btn primary', onclick: applyCrop }, 'Crop  ', h('kbd', null, '↵'))));
}

async function applyCrop() {
  const p = S.byId.get(S.focus);
  const r = CROP.rect;
  const full = r[0] < 0.002 && r[1] < 0.002 && r[2] > 0.998 && r[3] > 0.998;
  endCrop();
  await meta('crop', { crop: full ? null : r }, [p.id]);
  toast(full ? 'Crop removed' : 'Cropped. The original is kept, so you can change it later.', { action: 'Undo', onAction: undo });
}

function endCrop() {
  S.mode = null; CROP = null;
  $$('.crop-box, .shade').forEach(el => el.remove());
  renderLoupe();
}

/* zoom to 100% */
function toggleZoom() {
  const p = S.byId.get(S.focus);
  if (!p || !S.loupe) return;
  const z = $('.lp-zoom'), fr = $('.lp-frame');
  if (S.mode === 'zoom') {
    S.mode = null; z.hidden = true; put(z, ); fr.hidden = false;
    return;
  }
  if (p.kind !== 'image') return;
  S.mode = 'zoom';
  // the point under the pointer stays under the pointer; with the pointer off the photo, its middle
  const shown = $('.lp-img').getBoundingClientRect();
  fr.hidden = true; z.hidden = false;
  let fx = (MOUSE.x - shown.left) / shown.width, fy = (MOUSE.y - shown.top) / shown.height;
  const onPhoto = fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1;
  if (!onPhoto) { fx = fy = 0.5; }
  const img = h('img', { src: `/original/${p.id}?k=${p.tk}`, draggable: 'false' });
  img.onload = () => {
    const zr = z.getBoundingClientRect();
    const ax = onPhoto ? MOUSE.x - zr.left : z.clientWidth / 2, ay = onPhoto ? MOUSE.y - zr.top : z.clientHeight / 2;
    z.scrollLeft = img.offsetLeft + fx * img.offsetWidth - ax;
    z.scrollTop = img.offsetTop + fy * img.offsetHeight - ay;
  };
  put(z, img);
  let drag = null;
  z.onpointerdown = e => { drag = { x: e.clientX, y: e.clientY, l: z.scrollLeft, t: z.scrollTop }; z.setPointerCapture(e.pointerId); };
  z.onpointermove = e => { if (drag) { z.scrollLeft = drag.l - (e.clientX - drag.x); z.scrollTop = drag.t - (e.clientY - drag.y); } };
  z.onpointerup = () => { drag = null; };
}

window.addEventListener('resize', () => { if (S.loupe) renderLoupe(); });
// where the pointer is, so Z zooms in on that spot
const MOUSE = { x: -1, y: -1 };
document.addEventListener('mousemove', e => { MOUSE.x = e.clientX; MOUSE.y = e.clientY; }, { passive: true });

/* ------------------------------------------------------------------ import */

function locationField() {
  const input = h('input', { list: 'place-options', autocomplete: 'off', spellcheck: 'false',
    'aria-label': 'Place or trip', placeholder: 'Place or trip name', value: S.currentLocation });
  const clear = h('button', { class: 'btn', onclick: () => {
    input.value = ''; input.dispatchEvent(new Event('input')); input.focus();
  } }, 'Clear');
  return { input, el: h('div', { class: 'row' }, input, clear,
    h('datalist', { id: 'place-options' }, [...S.places].map(t => h('option', { value: t })))) };
}

function openLocation(batch = false) {
  const { input, el } = locationField();
  const ids = [...S.lastImport];
  const start = ids.indexOf(S.focus);
  const scope = h('select', { 'aria-label': 'Apply location to' },
    h('option', { value: 'future' }, 'Future imports'),
    ids.length ? h('option', { value: 'batch' }, 'Last import and future imports') : null,
    start > 0 ? h('option', { value: 'from' }, 'From this photo onward and future imports') : null,
    h('option', { value: 'dates' }, 'Trip dates only'));
  if (batch && ids.length) scope.value = start > 0 ? 'from' : 'batch';
  const p = S.byId.get(S.focus);
  const day = p && photoDay(p);
  const date = name => h('input', { type: 'date', 'aria-label': name, value: day || '' });
  const first = date('First day'), last = date('Last day');
  const dates = h('div', { class: 'row' }, first, 'to', last);
  const hint = h('div', { class: 'muted' });
  const save = h('button', { class: 'btn primary' });
  let trip = [];
  const update = () => {
    const place = input.value.trim();
    dates.hidden = scope.value !== 'dates';
    save.disabled = false;
    if (!dates.hidden) {
      trip = S.photos.filter(p => {
        const d = photoDay(p);
        return first.value && d >= first.value && d <= last.value;
      }).map(p => p.id);
      hint.textContent = 'Uses the year in your month folders. Other places and future imports stay unchanged.';
      save.textContent = 'Tag ' + plural(trip.length, 'photo');
      save.disabled = !place || !trip.length;
    } else {
      const n = scope.value === 'future' ? 0 : ids.slice(scope.value === 'from' ? start : 0).filter(id => S.byId.has(id)).length;
      hint.textContent = (n ? `Updates the automatic location on ${plural(n, 'photo')}. ` : '') +
        (place ? 'New imports will keep this location until you change it.' : 'New imports won’t get a location.');
      save.textContent = place ? 'Save location' : 'Turn off';
    }
  };
  for (const field of [input, scope, first, last]) field.addEventListener('input', update);
  save.onclick = async () => {
    save.disabled = true;
    const from = scope.value === 'from';
    try {
      const result = await api('/api/import/location', { location: input.value, scope: from ? 'batch' : scope.value,
        batch: ids, from: from ? ids[start] : null, ids: trip });
      closeModal();
      await loadState(true);
      pollPending();
      toast(result.count ? `Updated ${plural(result.count, 'photo')}` : result.location ? 'Location saved' : 'Location off');
    } finally { save.disabled = false; }
  };
  update();
  openModal(h('div', { class: 'dialog location-dialog' }, h('h2', null, 'Current location'), el, scope, dates, hint,
    h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), save)));
  input.focus();
  input.select();
}

async function openImport() {
  let sources = [];
  try { sources = await (await fetch('/api/import/sources')).json(); } catch {}
  const pathInput = h('input', { placeholder: '/Volumes/…  or drag a folder path here', spellcheck: 'false' });
  const body = h('div', { class: 'imp-body' });
  const scanBtn = h('button', { class: 'btn primary', onclick: () => scan(pathInput.value) }, 'Look for new photos');
  const scan = async (path, bringBack = false) => {
    if (!path) return;
    put(body, h('p', { class: 'muted' }, 'Looking…'));
    let r;
    try { r = await api('/api/import/scan', { path, bringBack }); } catch { put(body, ); return; }
    showGroups(r);
  };
  // photos you deleted from pics before stay out, unless you ask for them back
  const bringBack = r => h('button', { class: 'link', onclick: () => scan(r.source, true) },
    r.deleted === 1 ? 'Bring it back' : `Bring those ${r.deleted.toLocaleString()} back`);
  const skipNote = r => {
    const bits = [];
    if (r.skipped) bits.push(`${r.skipped.toLocaleString()} already in pics`);
    if (r.deleted && !r.broughtBack) bits.push(`${r.deleted.toLocaleString()} you deleted before`);
    return bits.length ? ` (skipping ${bits.join(' and ')})` : (r.broughtBack && r.deleted ? ` (including ${r.deleted.toLocaleString()} you deleted before)` : '');
  };
  const showGroups = r => {
    if (!r.groups.length) {
      if (r.deleted && !r.broughtBack) {
        put(body, h('p', null, r.skipped
          ? `All ${plural(r.total, 'photo')} there are already in pics, or you deleted them before. `
          : `You deleted ${r.deleted === 1 ? 'that photo' : `all ${plural(r.total, 'photo')} there`} from pics before. `, bringBack(r)));
        return;
      }
      put(body, h('p', null, r.total ? `All ${plural(r.total, 'photo')} there are already in pics.` : 'No photos found there.'));
      return;
    }
    const rows = r.groups.map(g => {
      const cb = h('input', { type: 'checkbox', checked: true });
      return { g, cb, el: h('label', { class: 'imp-row' }, cb, h('span', { class: 'path' }, `pics / ${folderLabel(g.folder)}`), h('span', { class: 'n' }, plural(g.count, 'photo'))) };
    });
    const location = locationField();
    const mode = r.card ? 'copy' : 'move';
    const copy = h('input', { type: 'radio', name: 'mode', value: 'copy', checked: mode === 'copy' || null });
    const move = h('input', { type: 'radio', name: 'mode', value: 'move', checked: mode === 'move' || null });
    const go = h('button', { class: 'btn primary', onclick: () => run() }, 'Import  ', h('kbd', null, '↵'));
    const run = async () => {
      go.disabled = true;
      try { await api('/api/import/run', {
        groups: rows.map(x => ({ key: x.g.key, include: x.cb.checked })),
        location: location.input.value,
        mode: move.checked ? 'move' : 'copy',
      }); } catch { go.disabled = false; return; }
      const bar = h('div', { class: 'bar' }, h('div'));
      const msg = h('p', null, 'Importing…');
      put(body, msg, bar);
      const job = await waitJob(importProgress(msg, bar));
      closeModal();
      await showImported(job);
    };
    put(body, 
      h('p', null, `Found ${plural(r.groups.reduce((a, g) => a + g.count, 0), 'new photo')}` + skipNote(r) + '. ',
        r.deleted && !r.broughtBack ? bringBack(r) : null, r.deleted && !r.broughtBack ? ' ' : null,
        'Each goes into the folder for the month it was taken.'),
      ...rows.map(x => x.el),
      h('div', { class: 'imp-place' }, h('b', null, 'Current location'), location.el,
        h('span', { class: 'muted' }, 'Tags this batch and future imports. Leave blank to turn off.')),
      h('div', { class: 'imp-mode' }, h('label', null, copy, ' Copy (leave the originals where they are)'), h('label', null, move, ' Move')),
      h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), go));
    S.modal.onKey = e => { if (e.key === 'Enter' && !go.disabled && document.activeElement.tagName !== 'INPUT') { run(); return true; } return false; };
  };
  openModal(h('div', { class: 'dialog wide' },
    h('h2', null, 'Import photos'),
    sources.length ? h('div', { class: 'sources' }, sources.map(s => h('button', { class: 'btn source', onclick: () => { pathInput.value = s.path; scan(s.path); } }, '📷 ', s.label))) :
      h('p', { class: 'muted' }, 'No camera card found. Put the card in, or pick a folder.'),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: async () => {
      const j = await api('/api/import/choose');
      if (j.path) { pathInput.value = j.path; scan(j.path); }
    } }, 'Choose a folder…'), pathInput, scanBtn),
    body));
  pathInput.addEventListener('keydown', e => { if (e.key === 'Enter') scan(pathInput.value); e.stopPropagation(); });
  if (sources.length === 1) { pathInput.value = sources[0].path; scan(sources[0].path); }
}

const importProgress = (msg, bar) => j => {
  bar.firstChild.style.width = (j.total ? 100 * j.done / j.total : 0) + '%';
  msg.textContent = j.total ? `Importing ${j.done.toLocaleString()} of ${plural(j.total, 'photo')}…` : j.message;
};

// Keep the batch in shooting order, even when other imports still have unseen photos.
async function showImported(job) {
  await loadState(true);
  if (job.status !== 'done') { toast(job.message || 'Import failed', { error: true }); return; }
  const r = job.result || {};
  if (!r.count) {
    const bits = [];
    if (r.skipped) bits.push(`${r.skipped.toLocaleString()} already in pics`);
    if (r.deleted) bits.push(`${r.deleted.toLocaleString()} you deleted before`);
    toast(`${job.message}${bits.length ? ` (${bits.join(', ')})` : ''}.`);
    return;
  }
  S.minRating = 0; S.tagFilter = []; S.tagExclude = []; S.search = '';
  setView({ kind: S.lastImport.length ? 'batch' : 'unrated', key: '' });
  toast(`${job.message}. Go through them with Space.`);
  if (S.list.length) { setFocus(S.list[0]); openLoupe(); }
}

// a camera card was just plugged in: Lightbox opened itself with ?card=N and the import is under way
async function cardImport(seq) {
  const j = await (await fetch('/api/job')).json();
  if (j.kind !== 'import' || j.card !== seq) return;
  const bar = h('div', { class: 'bar' }, h('div'));
  const msg = h('p', null, j.message || 'Looking at the card…');
  openModal(h('div', { class: 'dialog' }, h('h2', null, 'Importing from the card'), msg, bar,
    h('div', { class: 'imp-place muted' }, 'Current location · ' + (S.currentLocation || 'Off') + '. You can change it during review.')));
  const job = await waitJob(importProgress(msg, bar));
  closeModal();
  await showImported(job);
}

async function waitJob(onTick) {
  for (;;) {
    const j = await (await fetch('/api/job')).json();
    if (onTick) onTick(j);
    if (j.status !== 'running') return j;
    await new Promise(r => setTimeout(r, 400));
  }
}

/* ------------------------------------------------------------------ one-time tidy-up */

async function openTidy() {
  const body = h('div', { class: 'tidy-body' }, h('p', null, 'Looking through every photo folder and comparing the copies…'), h('div', { class: 'bar' }, h('div')));
  openModal(h('div', { class: 'dialog wide tall' }, h('h2', null, 'Tidy up your photo folders'), body));
  try { await api('/api/tidy/plan'); } catch { return; }
  const job = await waitJob(j => { const b = $('.bar > div', body); if (b) b.style.width = (j.total ? 100 * j.done / j.total : 5) + '%'; });
  if (job.status !== 'done') { put(body, h('p', { class: 'error-text' }, job.message || 'Something went wrong')); return; }
  const r = job.result;
  const list = (items, fmt) => h('ul', { class: 'plan-list' }, items.map(x => h('li', null, fmt(x))));
  const sec = (title, desc, n, content) => h('details', { class: 'plan-sec' }, h('summary', null, h('b', null, title), n != null ? h('span', { class: 'n' }, n) : null, h('span', { class: 'desc' }, desc)), content);
  const arrow = x => [h('span', { class: 'from' }, x.from), ' → ', h('span', { class: 'to' }, x.to)];
  const clutter = h('input', { type: 'checkbox', checked: true });
  const shotSetting = h('input', { type: 'checkbox' });
  const go = h('button', { class: 'btn primary', onclick: () => apply() }, 'Tidy up');
  const apply = async () => {
    go.disabled = true;
    await api('/api/tidy/apply', { clutter: clutter.checked, screenshotSetting: shotSetting.checked });
    const bar = h('div', { class: 'bar' }, h('div'));
    put(body, h('p', null, 'Tidying… (this takes a minute)'), bar);
    const j = await waitJob(j => { bar.firstChild.style.width = (j.total ? 100 * j.done / j.total : 0) + '%'; });
    await loadState(true);
    if (j.status === 'done') {
      put(body, h('p', null, h('b', null, 'Done. '), 'Your albums, stars and tags are in place. Press F to search for them.'),
        j.result.notes.length ? list(j.result.notes, x => x) : null,
        h('div', { class: 'actions' }, h('button', { class: 'btn primary', onclick: closeModal }, 'Have a look')));
    } else put(body, h('p', { class: 'error-text' }, j.message), h('p', null, 'Nothing was lost: anything removed is in the Trash, and a record of every step is saved.'));
  };
  const sumStars = r.stars;
  put(body, 
    h('p', { class: 'lead' }, `You have ${plural(r.photos, 'distinct photo')}. Here's what changes. Nothing is permanently deleted: duplicate copies go to the Trash.`),
    r.months.length ? sec('Put every month inside pics', 'november and december are loose on the Desktop', null, list(r.months, x => arrow({ from: x.from, to: x.to }))) : null,
    sec('Remove duplicate copies', 'Each photo keeps exactly one file. Collections become albums instead of copies.', r.trash.length,
      list(r.trash, x => [h('span', { class: 'from' }, x.path), h('span', { class: 'muted' }, '  same as  '), h('span', { class: 'to' }, x.keep)])),
    r.moves.length ? sec('Photos that only lived in a collection folder', 'Moved back next to the other photos from that day', r.moves.length, list(r.moves, arrow)) : null,
    r.renames.length ? sec('Drop “copy” from file names', 'Where the original is gone and only a copy is left', r.renames.length, list(r.renames, arrow)) : null,
    sec('Colors become stars', '', null, h('ul', { class: 'plan-list big' },
      h('li', null, h('span', { class: 'stars r1' }, '★'), ` Orange, ${sumStars[1]} photos`),
      h('li', null, h('span', { class: 'stars r2' }, '★★'), ` Red, ${sumStars[2]} photos`),
      h('li', null, h('span', { class: 'stars r3' }, '★★★'), ` in a month's “_best” folder, ${sumStars[3]} photos`),
      sumStars[4] ? h('li', null, hardLabel(), ` ${sumStars[4]} photos`) : null,
      h('li', { class: 'muted' }, 'Finder shows orange, red, purple and green dots.'))),
    sec('Collection folders become albums', r.albums.map(a => a.name).join(', '), r.albums.length, list(r.albums, a => `${a.name}: ${plural(a.count, 'photo')}`)),
    sec('Tags', r.fixes.length ? r.fixes.map(f => `“${f.from}” becomes ${f.to}`).join('; ') : 'kept as they are', r.tags.length,
      h('div', null, list(r.tags, t => `${t.name}: ${t.count}`), r.fixes.length ? list(r.fixes, f => `“${f.from}” → ${f.to}`) : null)),
    r.empties.length ? sec('Empty folders removed afterwards', r.empties.join(', '), r.empties.length, list(r.empties, x => x)) : null,
    h('div', { class: 'plan-sec opt' },
      h('label', null, clutter, h('b', null, ' Also tidy the Desktop: '),
        `${plural(r.shots.length, 'screenshot')} and recordings go into a “screenshots” folder, and ${plural(r.spotify.length, 'Spotify history')} into “spotify histories”.`),
      h('label', { class: 'sub' }, shotSetting, ' Save future screenshots into that folder instead of the Desktop')),
    h('div', { class: 'actions' },
      h('button', { class: 'btn', onclick: closeModal }, 'Not now'),
      go));
}

/* ------------------------------------------------------------------ teaching the tag guesser */
// Step 1: you check a spread-out set of photos once per tag. Step 2: it learns from your answers only
// (each time you save a grid, for that tag), tags the photos it's sure about, takes back earlier guesses
// it's no longer sure of, and puts those and the unsure ones in a grid for you.

const pct = x => Math.round(x * 100) + '%';

// photos waiting for a yes or no on this tag: its suggestions first, then the unsure guesses, most likely first
function toCheck(t) {
  const g = (S.teach && S.teach.guesses[t]) || {};
  const sugg = S.photos.filter(p => p.sugg.includes(t) && !(p.id in g)).map(p => [p.id, 1]);
  const gs = Object.entries(g).filter(([id]) => S.byId.has(id) && !hasT(S.byId.get(id), t));
  return [...sugg, ...gs].sort((a, b) => b[1] - a[1]);
}
const hasLit = (p, t) => p.tags.some(x => x.toLowerCase() === t);
// has the tag, or one inside it: bart counts as transit, a name as people
const hasT = (p, t) => hasLit(p, t) || (t === 'people' && p.tags.some(x => x !== 'people' && S.people.has(x))) || inGroup(p, t, new Set());

async function openTeach() {
  if (!S.teach || !S.teach.sample.length) {
    await api('/api/teach/sample');
    await loadState(true);
  }
  const T = S.teach;
  const taught = new Set(T.taught);
  const next = T.tags.map(t => t.toLowerCase()).find(t => !taught.has(t));
  const nSample = T.sample.length;
  const rep = T.report || {};
  const rows = T.tags.map(tag => {
    const t = tag.toLowerCase();
    const r = rep[t];
    const waiting = toCheck(t).length;
    const auto = (T.auto[t] || []).filter(id => S.byId.has(id) && hasLit(S.byId.get(id), t));
    let how = h('span', { class: 'muted' }, taught.has(t) ? 'checked' : 'not checked yet');
    if (r && r.status === 'ok') {
      how = h('span', null,
        r.sureRight != null ? h('b', null, `right ${pct(r.sureRight)} when sure`) : h('b', null, 'never sure yet'),
        h('span', { class: 'muted' }, ` · finds\u00a0${pct(r.foundSure)}\u00a0alone, ${pct(r.foundMaybe)}\u00a0go\u00a0to\u00a0you, misses\u00a0${pct(r.missed)}`));
    } else if (r && r.status === 'few') {
      how = h('span', { class: 'muted' }, `needs more examples (${r.checkedYes} of ${r.checked} checked had it)`,
        waiting ? ': check the look-alikes' : '');
    }
    return h('tr', null,
      h('td', { class: 'tname' }, taught.has(t) ? h('span', { class: 'ok' }, '✓ ') : null, tag),
      h('td', null, how),
      h('td', { class: 'acts' },
        h('button', { class: 'btn small', title: `Go through the ${nSample} teaching photos for ${tag}`, onclick: () => teachTag(t) }, taught.has(t) ? 'Redo' : 'Check'),
        auto.length ? h('button', { class: 'btn small', title: 'Tagged on its own. Untick any that are wrong.', onclick: () => reviewAuto(t) }, `${auto.length} added`) : null,
        waiting ? h('button', { class: 'btn small primary', onclick: () => reviewTag(t) }, `${waiting} to check`) : null));
  });
  const learnBtn = h('button', { class: 'btn primary', disabled: !taught.size || null, title: 'Learn every tag again from all your answers and re-check its earlier guesses', onclick: () => runLearn(body) }, 'Relearn all');
  const body = h('div');
  openModal(h('div', { class: 'dialog wide tall teach' },
    h('h2', null, 'Teach the tag guesser'),
    h('p', null, h('b', null, '1. '), `Go through ${nSample} photos from across your library, one tag at a time. Click the ones that have it, then `, h('kbd', null, '↵'), '. Its guesses are already ticked, so mostly you fix them.'),
    next ? h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => teachTag(next, true) }, taught.size ? `Continue with ${next}` : `Start with ${next}`),
      h('span', { class: 'muted' }, `${taught.size} of ${T.tags.length} tags done`)) : null,
    h('p', { class: 'step2' }, h('b', null, '2. '), 'Each time you save a grid, it learns that tag again from your answers (never from its own guesses) and tells you how often it gets it right. Photos it\'s sure about get tagged; earlier guesses it\'s no longer sure of come off. Those and the unsure ones wait for you below. ', h('kbd', null, '⌘Z'), ' takes back a grid and what it guessed from it.'),
    h('div', { class: 'row' }, learnBtn, body),
    h('table', { class: 'teach-table' }, rows),
    h('p', { class: 'muted' }, 'Adding or removing one of these tags anywhere (here, while browsing, on your phone) counts as an answer, and a tag you take off never comes back on its own. Relearn all uses them for every tag at once.')));
}

async function runLearn(body) {
  try { await api('/api/teach/learn'); } catch { return; }
  const bar = h('div', { class: 'bar' }, h('div'));
  const msg = h('span', { class: 'muted' }, 'Looking at your photos…');
  put(body, msg, bar);
  const j = await waitJob(j => {
    bar.firstChild.style.width = (j.total ? 100 * j.done / j.total : 5) + '%';
    msg.textContent = j.message + (j.total ? ` ${j.done} of ${j.total}` : '');
  });
  await loadState(true); pollPending();
  if (j.status !== 'done') { toast(j.message || 'Something went wrong', { error: true }); return; }
  toast(j.message);
  openTeach();
}

function teachTag(t, chain) {
  const T = S.teach;
  const ids = T.sample.filter(id => S.byId.has(id));
  const g = T.guesses[t] || {};
  const taughtNow = new Set(T.taught);
  openCheck({
    tag: t, ids,
    ticked: id => { const p = S.byId.get(id); return hasT(p, t) || p.sugg.includes(t) || (g[id] || 0) >= 0.5; },
    title: `Which of these have ${t}?`,
    sub: chain ? `Tag ${taughtNow.size + 1} of ${T.tags.length}` : 'Teaching photos',
    done: () => {
      taughtNow.add(t);
      const nxt = chain && T.tags.map(x => x.toLowerCase()).find(x => !taughtNow.has(x) && x !== t);
      if (nxt) { toast(`${t} done`); teachTag(nxt, true); } else openTeach();
    },
  });
}

function reviewTag(t) {
  const list = toCheck(t);
  const pr = new Map(list);
  openCheck({ tag: t, ids: list.map(([id]) => id), ticked: id => pr.get(id) >= 0.5, title: `Which of these have ${t}?`, sub: 'Its unsure guesses, most likely first', done: openTeach });
}

function reviewAuto(t) {
  const ids = (S.teach.auto[t] || []).filter(id => S.byId.has(id) && hasT(S.byId.get(id), t));
  openCheck({ tag: t, ids, ticked: () => true, title: `Tagged ${t} on its own. Untick any that are wrong.`, sub: 'Already tagged', done: openTeach });
}

/* the check grid: click photos to flip yes / no, ↵ saves the page */
const PAGE = 60;
function openCheck(o) {
  closeModal();
  if (!o.ids.length) { toast('Nothing to check'); openTeach(); return; }
  S.check = { ...o, page: 0, yes: new Set(o.ids.filter(o.ticked)), focus: 0, big: false };
  $('#check').hidden = false;
  renderCheck();
}
function closeCheck() {
  S.check = null;
  $('#check').hidden = true;
  put($('#check'));
}
function checkPage() {
  const c = S.check;
  return c.ids.slice(c.page * PAGE, (c.page + 1) * PAGE);
}
function renderCheck() {
  const c = S.check, el = $('#check');
  const ids = checkPage();
  const pages = Math.ceil(c.ids.length / PAGE);
  const nYes = ids.filter(id => c.yes.has(id)).length;
  c.focus = clamp(c.focus, 0, ids.length - 1);
  const grid = h('div', { class: 'ck-grid', style: `--tile:${S.tile}px` }, ids.map((id, k) => {
    const p = S.byId.get(id);
    return h('div', {
      class: 'ck-tile' + (c.yes.has(id) ? ' yes' : '') + (k === c.focus ? ' focus' : ''),
      onclick: () => { c.focus = k; flipCheck(id); },
      ondblclick: () => { c.focus = k; c.big = true; renderCheck(); },
    }, h('img', { src: thumbUrl(p), loading: 'lazy', alt: '', draggable: 'false' }), h('span', { class: 'mark' }, c.yes.has(id) ? '✓' : ''));
  }));
  const fp = S.byId.get(ids[c.focus]);
  put(el,
    h('div', { class: 'ck-top' },
      h('div', null, h('h2', null, c.title), h('div', { class: 'muted' }, c.sub, pages > 1 ? ` · page ${c.page + 1} of ${pages}` : '', ` · ${nYes} of ${ids.length} ticked`)),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn', onclick: () => setAllCheck(true) }, 'All yes ', h('kbd', null, 'Y')),
      h('button', { class: 'btn', onclick: () => setAllCheck(false) }, 'All no ', h('kbd', null, 'N')),
      h('button', { class: 'btn primary', onclick: saveCheck }, pages > c.page + 1 ? 'Save, next page ' : 'Save ', h('kbd', null, '↵')),
      h('button', { class: 'lp-close', title: 'Close without saving this page (Esc)', onclick: () => { closeCheck(); openTeach(); } }, '×')),
    h('div', { class: 'ck-hint muted' }, 'Click a photo to flip it. Ticked = has ', h('b', null, c.tag), '. ',
      h('kbd', null, 'Space'), ' flips the outlined one, ', h('kbd', null, 'Z'), ' shows it big, ', h('kbd', null, '- ='), ' photo size.'),
    grid,
    c.big && fp ? h('div', { class: 'ck-big', onclick: () => { c.big = false; renderCheck(); } },
      h('img', { src: previewUrl(fp), alt: '' }),
      h('div', { class: 'ck-big-bar' }, c.yes.has(fp.id) ? `✓ has ${c.tag}` : `no ${c.tag}`, '   ', h('kbd', null, 'Space'), ' flip  ', h('kbd', null, '← →'), ' next  ', h('kbd', null, 'Z'), ' back')) : null);
  const f = grid.children[c.focus];
  if (f && !c.big) f.scrollIntoView({ block: 'nearest' });
}
function flipCheck(id) {
  const c = S.check;
  c.yes.has(id) ? c.yes.delete(id) : c.yes.add(id);
  renderCheck();
}
function setAllCheck(v) {
  for (const id of checkPage()) v ? S.check.yes.add(id) : S.check.yes.delete(id);
  renderCheck();
}
async function saveCheck() {
  const c = S.check;
  const ids = checkPage();
  const yes = ids.filter(id => c.yes.has(id)), no = ids.filter(id => !c.yes.has(id));
  const last = (c.page + 1) * PAGE >= c.ids.length;
  const hint = $('#check .ck-hint');
  if (last && hint) hint.textContent = 'Saving, and learning from your answers…';
  let r;
  try { r = await api('/api/teach/check', { tag: c.tag, yes, no, learn: last }); } catch { return; }
  await loadState(true); pollPending();
  if (!last) { c.page++; c.focus = 0; renderCheck(); $('#check .ck-grid').scrollTop = 0; return; }
  closeCheck();
  const L = r.learned;
  const what = L ? [L.added && `tagged ${L.added} more`, L.off && `took ${L.off} back`, L.unsure && `${L.unsure} to check`].filter(Boolean).join(', ') : '';
  toast(`Saved ${c.tag}` + (what ? ` · ${what}` : ''), { action: 'Undo', onAction: undo });
  c.done();
}
function checkKey(e) {
  const c = S.check;
  const ids = checkPage();
  const k = e.key;
  const perRow = () => {
    const tiles = $$('#check .ck-tile');
    if (tiles.length < 2) return 1;
    const top = tiles[0].getBoundingClientRect().top;
    const n = tiles.findIndex(t => t.getBoundingClientRect().top > top + 2);
    return n < 0 ? tiles.length : n;
  };
  const go = d => { c.focus = clamp(c.focus + d, 0, ids.length - 1); renderCheck(); };
  if ((e.metaKey || e.ctrlKey) && (k === 'z' || k === 'Z')) { e.preventDefault(); return; }
  const map = {
    ArrowLeft: () => go(-1), ArrowRight: () => go(1),
    ArrowUp: () => !c.big && go(-perRow()), ArrowDown: () => !c.big && go(perRow()),
    ' ': () => flipCheck(ids[c.focus]), x: () => flipCheck(ids[c.focus]), X: () => flipCheck(ids[c.focus]),
    z: () => { c.big = !c.big; renderCheck(); }, Z: () => { c.big = !c.big; renderCheck(); },
    y: () => setAllCheck(true), Y: () => setAllCheck(true), n: () => setAllCheck(false), N: () => setAllCheck(false),
    Enter: saveCheck,
    Escape: () => { if (c.big) { c.big = false; renderCheck(); } else { closeCheck(); openTeach(); } },
    '-': () => { zoomTiles(-30); renderCheck(); }, '=': () => { zoomTiles(30); renderCheck(); }, '+': () => { zoomTiles(30); renderCheck(); },
  };
  const fn = map[k];
  if (fn) { e.preventDefault(); fn(); }
}

/* the People screen: two lists, Everyone else and Family. Each holds groups of look-alike faces nobody has
   named yet, and the people you've named. Go down a list: name a group, put someone in the family, or move on. */
const faceKey = ([id, k]) => id + '/' + k;
const entryKey = e => e.kind === 'person' ? 'p:' + e.name : faceKey(e.faces[0]);
async function openFaces() {
  closeModal();
  S.faces = { data: null, tab: 'others', sel: 0, yes: new Set(), big: null, name: '', key: null };
  S.facesWaiting = 0; renderSidebar();
  $('#check').hidden = false;
  put($('#check'), h('div', { class: 'ck-top' }, h('h2', { class: 'loading' }, h('span', { class: 'spin' }), 'Looking at faces…'), h('span', { class: 'muted' }, h('kbd', null, 'Esc'), ' back')));
  await loadFaces();
}
function facesLists(d) {
  const fam = new Set(d.familyMembers);
  const famLike = g => !!g.guess && (g.guess === 'family' || fam.has(g.guess));
  const people = [...d.people].sort((a, b) => b.photos - a.photos || a.name.localeCompare(b.name));
  return {
    others: [
      ...d.groups.filter(g => !famLike(g)).map(g => ({ ...g, kind: 'new', sec: 'New faces' })),
      ...people.filter(p => !p.family).map(p => ({ ...p, kind: 'person', sec: 'Named' })),
    ],
    family: [
      ...d.groups.filter(famLike).map(g => ({ ...g, kind: 'new', fam: true, sec: 'Look like family' })),
      ...d.family.map(g => ({ ...g, kind: 'famgroup', sec: 'Family, no name' })),
      ...people.filter(p => p.family).map(p => ({ ...p, kind: 'person', sec: 'Named' })),
    ],
  };
}
async function loadFaces(step = 0) {
  const f = S.faces;
  let d;
  try { d = await api('/api/faces/groups'); } catch { closeFaces(); return; }
  if (S.faces !== f) return;
  f.data = d;
  f.lists = facesLists(d);
  pickFace(f.sel + step);
}
// select the entry at this place in the current list (after an action the next one slides into it)
function pickFace(i) {
  const f = S.faces, list = f.lists[f.tab];
  f.sel = clamp(i, 0, Math.max(0, list.length - 1));
  const e = list[f.sel];
  if (!e || entryKey(e) !== f.key) {
    f.key = e ? entryKey(e) : null;
    f.yes = new Set(e && e.kind !== 'person' ? e.faces.map(faceKey) : []);
    f.name = e && e.kind === 'new' && e.guess && e.guess !== 'family' ? e.guess : '';
    f.big = null;
  }
  renderFaces();
}
function closeFaces() {
  S.faces = null;
  $('#check').hidden = true;
  put($('#check'));
}
function facesTab(t) {
  const f = S.faces;
  if (f.tab === t) return;
  f.tab = t; f.key = null;
  pickFace(0);
}
function renderFaces() {
  const f = S.faces, el = $('#check'), list = f.lists[f.tab], e = list[f.sel];
  const nNew = t => f.lists[t].filter(x => x.kind === 'new').length;
  const tab = (t, label) => h('button', { class: f.tab === t ? 'on' : '', onclick: () => facesTab(t) }, label,
    nNew(t) ? h('span', { class: 'pp-n' }, nNew(t)) : null);
  // the list on the left
  const rows = [];
  let sec = null;
  list.forEach((x, i) => {
    if (x.sec !== sec) { sec = x.sec; rows.push(h('div', { class: 'sub-h' }, sec)); }
    const av = x.faces[0] ? h('img', { class: 'pp-av', src: `/face/${x.faces[0][0]}/${x.faces[0][1]}`, loading: 'lazy', alt: '' }) : h('span', { class: 'pp-av' });
    const label = x.kind === 'person' ? x.name
      : x.kind === 'famgroup' ? (x.mixed ? 'Seen once each' : 'No name')
      : x.guess && x.guess !== 'family' ? `${x.guess}?` : 'No name';
    const n = x.kind === 'person' ? plural(x.photos, 'photo') : plural(x.faces.length, 'face');
    rows.push(h('div', { class: 'pp-row' + (i === f.sel ? ' sel' : ''), onclick: () => pickFace(i) }, av,
      h('span', { class: 'pp-label' }, label), h('span', { class: 'pp-count' }, n)));
  });
  const side = h('div', { class: 'pp-list' }, rows.length ? rows : h('div', { class: 'muted pp-empty' }, f.tab === 'family'
    ? 'No family yet. In Everyone else, press In family on a group or a person.' : 'Nobody here.'));
  put(el,
    h('div', { class: 'ck-top' }, h('h2', null, 'People'),
      h('div', { class: 'seg pp-tabs' }, tab('others', 'Everyone else'), tab('family', 'Family')),
      h('span', { class: 'grow' }),
      h('button', { class: 'lp-close', title: 'Close (Esc)', onclick: closeFaces }, '×')),
    h('div', { class: 'pp-body' }, side, e ? faceDetail(e) : h('div', { class: 'pp-detail muted pp-empty' }, 'Nothing to do here.')));
  const s = side.querySelector('.pp-row.sel');
  if (s) s.scrollIntoView({ block: 'nearest' });
  const input = el.querySelector('.fc-name');
  if (input && !f.big) setTimeout(() => { if (S.faces === f && document.activeElement !== input) { input.focus(); input.select(); } }, 0);
}
function faceDetail(e) {
  const f = S.faces;
  const nd = e => e.preventDefault();      // buttons don't take the focus away from the name box
  const btn = (label, fn, o = {}) => h('button', { class: 'btn' + (o.primary ? ' primary' : ''), title: o.title, onmousedown: nd, onclick: fn }, label, o.key ? h('kbd', null, o.key) : null);
  const ticks = e.kind !== 'person';
  const n = ticks ? e.faces.filter(x => f.yes.has(faceKey(x))).length : e.faces.length;
  const some = n === e.faces.length ? 'them' : n;
  const input = () => h('input', {
    class: 'fc-name', list: 'fc-names', placeholder: e.kind === 'new' ? 'Their name' : 'Give them a name', value: f.name,
    autocomplete: 'off', spellcheck: 'false', oninput: ev => { f.name = ev.target.value; },
  });
  let title, sub, acts, hint;
  if (e.kind === 'person') {
    title = e.name;
    sub = `${plural(e.photos, 'photo')}` + (e.faces.length ? ` · ${plural(e.faces.length, 'clear face')}` : '');
    acts = [e.family ? btn('Not family', () => familyPerson(e, false), { key: '⇧↵' }) : btn('In family', () => familyPerson(e, true), { key: '⇧↵' }),
      h('span', { class: 'grow' }), btn('Next', () => pickFace(f.sel + 1), { key: '↵' })];
    hint = e.family ? `${e.name}'s photos show under family.` : `Put ${e.name} in the family and their photos show under family too.`;
  } else if (e.kind === 'famgroup') {
    title = e.mixed ? 'Family, seen once each' : 'Family, no name yet';
    sub = plural(e.faces.length, 'face');
    acts = [input(), btn(`Name ${some} `, () => nameFaces(true), { primary: true, key: '↵' }),
      h('span', { class: 'grow' }), btn('Not family', notFamily, { title: 'Untick any that are family first' }), btn('Next', () => pickFace(f.sel + 1))];
    hint = 'Their photos are tagged family. Type a name if you want one; untick faces that aren\'t this person first.';
  } else {
    title = e.fam ? 'Family? Who is this?' : 'Who is this?';
    sub = plural(e.faces.length, 'face') + (e.guess ? ` · looks like ${e.guess === 'family' ? 'your family' : e.guess}` : '');
    acts = [input(), btn(`Name ${some} `, () => f.name.trim() ? nameFaces(!!e.fam) : pickFace(f.sel + 1), { primary: true, key: '↵' }),
      btn(e.fam ? 'Family, no name ' : 'In family ', () => nameFaces(true), { key: '⇧↵', title: 'With a name: name them and put them in the family. Without: tag their photos family.' }),
      h('span', { class: 'grow' }),
      e.fam ? btn('Not family', notFamily) : null,
      btn('Skip', () => pickFace(f.sel + 1), { title: 'Come back to them later' }),
      e.fam ? null : btn("Don't know them", strangerFaces, { title: "Someone you don't know; they won't be asked about again" })];
    hint = 'Type a name, then ↵. Click any face that isn\'t them first; they\'ll come back in another group.';
  }
  const grid = e.faces.length ? h('div', { class: 'ck-grid fc-grid', style: `--tile:${Math.max(110, Math.min(S.tile, 160))}px` }, e.faces.map(x => {
    const key = faceKey(x), p = S.byId.get(x[0]), on = !ticks || f.yes.has(key);
    return h('div', {
      class: 'ck-tile' + (on ? ' yes' : '') + (ticks ? '' : ' plain'), title: p ? p.name : '',
      onmousedown: nd,
      onclick: () => { if (!ticks) { f.big = x[0]; renderFaces(); return; } on ? f.yes.delete(key) : f.yes.add(key); renderFaces(); },
      ondblclick: () => { f.big = x[0]; renderFaces(); },
    }, h('img', { src: `/face/${x[0]}/${x[1]}`, loading: 'lazy', alt: '', draggable: 'false' }), ticks ? h('span', { class: 'mark' }, on ? '✓' : '') : null);
  })) : h('div', { class: 'muted pp-empty' }, 'No clear faces found in their photos.');
  const bp = f.big && S.byId.get(f.big);
  return h('div', { class: 'pp-detail' },
    h('div', { class: 'pp-head' }, h('div', { class: 'pp-title' }, h('h2', null, title), h('div', { class: 'muted' }, sub)), ...acts),
    h('datalist', { id: 'fc-names' }, f.data.people.map(p => h('option', { value: p.name }))),
    h('div', { class: 'ck-hint muted' }, hint, ticks ? ' Double-click a face to see the whole photo.' : ' Click a face to see the whole photo.'),
    grid,
    bp ? h('div', { class: 'ck-big', onclick: () => { f.big = null; renderFaces(); } },
      h('img', { src: previewUrl(bp), alt: '' }), h('div', { class: 'ck-big-bar' }, bp.name, '  ·  click or ', h('kbd', null, 'Esc'), ' to go back')) : null);
}
function tickedFaces() {
  const f = S.faces, e = f.lists[f.tab][f.sel];
  const faces = e.faces.filter(x => f.yes.has(faceKey(x)));
  if (!faces.length) toast('Tick at least one face');
  return [e, faces, e.faces.filter(x => !f.yes.has(faceKey(x)))];
}
async function facesAction(path, body, msg) {
  const f = S.faces;
  let j;
  try { j = await api(path, body); } catch { return; }
  if (S.faces !== f) return;
  toast(msg(j), { action: 'Undo', onAction: undoFaces });
  loadState(true).then(pollPending);
  await loadFaces();
}
function nameFaces(family) {
  const [, faces, not] = tickedFaces();
  if (!faces.length) return;
  const name = S.faces.name.trim();
  const tagged = j => j.count ? `, ${plural(j.count, 'photo')} tagged` : '';
  facesAction('/api/faces/name', { name, family, faces, not },
    j => (name ? `Named ${plural(faces.length, 'face')} ${name}${family ? ', in family' : ''}` : `Marked ${plural(faces.length, 'face')} family`) + tagged(j));
}
function strangerFaces() {
  const [, faces] = tickedFaces();
  if (faces.length) facesAction('/api/faces/name', { name: '', faces }, () => 'Got it, they won\'t come up again');
}
function notFamily() {
  const [e, faces] = tickedFaces();
  if (faces.length) facesAction('/api/faces/notfamily', { faces, guess: e.guess || null },
    j => `Moved to Everyone else` + (j.count ? `, family tag taken off ${plural(j.count, 'photo')}` : ''));
}
function familyPerson(e, on) {
  facesAction('/api/faces/family', { name: e.name, on }, () => on ? `${e.name} is in the family` : `${e.name} is out of the family`);
}
async function undoFaces() {
  await undo();
  if (S.faces) await loadFaces();
}
function facesKey(ev) {
  const f = S.faces;
  if (!f.lists) { if (ev.key === 'Escape') closeFaces(); return; }
  const e = f.lists[f.tab][f.sel];
  const typing = (ev.target.tagName || '').toLowerCase() === 'input' && ev.target.value;
  if ((ev.metaKey || ev.ctrlKey) && (ev.key === 'z' || ev.key === 'Z')) { ev.preventDefault(); undoFaces(); return; }
  if (ev.key === 'Escape') { ev.preventDefault(); if (f.big) { f.big = null; renderFaces(); } else closeFaces(); return; }
  if (f.big || !e) return;
  if (!typing && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) { ev.preventDefault(); pickFace(f.sel + (ev.key === 'ArrowDown' ? 1 : -1)); return; }
  if (ev.key !== 'Enter') return;
  ev.preventDefault();
  if (e.kind === 'person') { ev.shiftKey ? familyPerson(e, !e.family) : pickFace(f.sel + 1); return; }
  if (ev.shiftKey && e.kind === 'new') { nameFaces(true); return; }
  if (!f.name.trim()) { pickFace(f.sel + 1); return; }
  nameFaces(e.kind === 'famgroup' || !!e.fam);
}

/* ------------------------------------------------------------------ help */

function openHelp() {
  const rows = [
    ['Moving around', [['← → ↑ ↓', 'Move between photos'], ['⇧ + arrows', 'Select several in a row'], ['⇧-click', 'Add or remove one photo'], ['⌘A', 'Select all'], ['Space or ↵', 'Open big / back to grid'], ['Esc', 'Back / clear selection'], ['F', 'Left sidebar with the search at its top: type a few letters, then ↵. Places, photos, and everything without a key. F again, Esc, or ↵ with nothing typed closes it'], ['⌘← ⌘→', 'Back / forward to places you went'], ['⌥↑ ⌥↓', 'Newer / older month'], ['⌘S', 'Save this search (F finds it)'], ['- =', 'Smaller / bigger thumbnails']]],
    ['Rating', [['1 2 3', 'Rate photos, with ★★★ for the month’s best. Press the same key again to clear.'], ['4', `${topRating} · above three stars`], ['0', 'Clear stars'], ['X', 'Reject (move all rejects to the Trash from “Rejected”)'], ['V', 'Compare side by side: the selected photos, or this one and the next']]],
    ['Fixing', [['L', 'Rotate left'], ['R', 'Rotate right'], ['C', 'Crop (in the big view; the original is kept)'], ['B', 'Brighten by the right amount (again: take it off; the original is kept)'], ['⇧B', 'A third of a stop brighter'], ['Z', 'Zoom to 100% where the pointer is (Z again: back)']]],
    ['Organizing', [['T', 'Tag or place (one place per photo; picking another replaces it)'], ['K / D', 'Keep / drop suggested tags'], ['A', 'Add to album'], ['S', 'Share with friends (a link to a gallery)'], ['⌘C', 'Copy the photos to paste into Messages (or drag them there)'], ['M', 'Move to folder'], ['⌫', 'Move to Trash (in an album: remove from album)'], ['⌘Z', 'Undo']]],
    ['Other', [['I', 'Show / hide the right panel (it stays put in the big view)'], ['Click', 'Picks a photo. ⌘-click or ⇧-click adds or removes one. Double-click opens it big'], ['⇥ in search', 'What you can do with a folder, album, tag or gallery: rename, share, put inside, delete…'], ['⇧↵ ⌥↵ in search', 'Only show / hide a tag, place or person where you are'], ['Right-click', 'More options on photos']]],
  ];
  openModal(h('div', { class: 'dialog wide help' },
    h('h2', null, 'Keyboard shortcuts'),
    h('div', { class: 'help-cols' }, rows.map(([t, ks]) => h('div', null, h('h4', null, t),
      h('table', null, ks.map(([k, d]) => h('tr', null, h('td', null, h('kbd', null, k)), h('td', null, d))))))),
    h('label', { class: 'auto' }, h('input', {
      type: 'checkbox', checked: S.autoAdvance || null,
      onchange: e => { S.autoAdvance = e.target.checked; store.set('autoAdvance', S.autoAdvance); },
    }), ' In the big view, jump to the next photo after giving stars or rejecting'),
    h('p', { class: 'muted' }, 'Search for a name, place, month or visible detail. Combine words to narrow the results. Your Mac detects details automatically. Only saved tags appear in Finder.')));
}

/* ------------------------------------------------------------------ keyboard */

document.addEventListener('keydown', e => {
  const tag = (e.target.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
  const cmd = e.metaKey || e.ctrlKey;
  if (!$('#menu').hidden && e.key === 'Escape') { hideMenu(); return; }
  if (S.check && !S.modal) { checkKey(e); return; }
  if (S.compare && !S.modal) { compareKey(e); return; }
  if (S.faces && !S.modal) { facesKey(e); return; }
  if (S.modal) {
    if (S.modal.onKey && S.modal.onKey(e)) { e.preventDefault(); return; }
    if (e.key === 'Escape') { closeModal(); e.preventDefault(); }
    return;
  }
  if (typing) {
    if (e.key === 'Escape' || e.key === 'Enter') { e.target.blur(); e.preventDefault(); }
    return;
  }
  // after a dead key (^ on AZERTY) the next letter can arrive accented: ê is still E
  const k = e.key.length === 1 ? e.key.normalize('NFD')[0] : e.key;
  // ⌥↑ ⌥↓: newer / older month
  if (e.altKey && !cmd && !e.shiftKey && (k === 'ArrowUp' || k === 'ArrowDown') && S.mode !== 'crop') {
    e.preventDefault(); stepMonth(k === 'ArrowUp' ? -1 : 1); return;
  }
  // the browser walks back itself (⌘←, ⌘[, swipe); only keep it from leaving Lightbox at the first step
  if (cmd && !e.shiftKey && k === 'ArrowLeft' && HIST.idx === 0) { e.preventDefault(); toast('This is the first place you went'); return; }
  // number row by physical position: on AZERTY the digits need Shift otherwise
  const dm = /^(?:Digit|Numpad)(\d)$/.exec(e.code);
  const digit = dm ? dm[1] : null;

  if (S.mode === 'crop') {
    if (k === 'Enter') applyCrop();
    else if (k === 'Escape') endCrop();
    else if (k === 'Backspace' || k === 'Delete') { CROP.rect = [0, 0, 1, 1]; CROP.ratio = null; paintCrop(); renderCropBar($('.lp-bottom')); }
    else if (digit >= '1' && digit <= '6') setRatio(+digit - 1);
    else if (k === 'x' || k === 'X') { CROP.flip = !CROP.flip; setRatio(RATIOS.findIndex(r => r.r === CROP.ratio)); }
    else return;
    e.preventDefault();
    return;
  }
  if (S.mode === 'zoom' && (k === 'Escape' || k === 'z' || k === 'Z' || k === ' ')) { toggleZoom(); e.preventDefault(); return; }

  if (cmd && (k === 'z' || k === 'Z') && !e.shiftKey) { undo(); e.preventDefault(); return; }
  if (cmd && (k === 'a' || k === 'A')) {
    if (S.loupe) return;
    S.sel = new Set(S.list); S.selBase = new Set(); paintSel(); renderInfo(); e.preventDefault(); return;
  }
  if (cmd && k === 'Backspace') { trashPhotos(targets()); e.preventDefault(); return; }
  if (cmd && (k === 'c' || k === 'C') && !e.shiftKey && !String(getSelection()).trim()) { copyPhotos(targets()); e.preventDefault(); return; }
  if (cmd && (k === 's' || k === 'S')) { saveSearch(); e.preventDefault(); return; }
  if (movedKey(e)) { e.preventDefault(); return; }
  if (cmd || e.altKey) return;
  if (digit && (digit === '0' || ratings.includes(+digit))) { e.preventDefault(); rate(+digit, true); return; }
  if (k === 'Enter' && e.shiftKey && S.view.kind === 'screen' && !S.loupe) { e.preventDefault(); nextScreenPage(); return; }

  const map = {
    ArrowLeft: () => S.loupe ? next(-1) : moveFocus('left', e.shiftKey),
    ArrowRight: () => S.loupe ? next(1) : moveFocus('right', e.shiftKey),
    ArrowUp: () => !S.loupe && moveFocus('up', e.shiftKey),
    ArrowDown: () => !S.loupe && moveFocus('down', e.shiftKey),
    Home: () => S.loupe ? setFocus(S.list[0]) : moveFocus('home', e.shiftKey),
    End: () => S.loupe ? setFocus(S.list[S.list.length - 1]) : moveFocus('end', e.shiftKey),
    ' ': () => S.loupe ? closeLoupe() : openLoupe(),
    Enter: () => S.loupe ? closeLoupe() : openLoupe(),
    Escape: () => {
      if (S.loupe) closeLoupe();
      else { S.sel = S.focus ? new Set([S.focus]) : new Set(); S.selBase = new Set(); S.anchor = S.focus; paintSel(); renderInfo(); }
    },
    x: reject, X: reject,
    l: () => rotate(-1), L: () => rotate(-1),
    r: () => rotate(1), R: () => rotate(1),
    z: toggleZoom, Z: toggleZoom,
    t: tagPicker, T: tagPicker,
    k: () => keepSugg(), K: () => keepSugg(),
    d: () => dropSugg(), D: () => dropSugg(),
    a: albumKey, A: albumPicker,
    s: sharePicker, S: sharePicker,
    m: movePicker, M: movePicker,
    c: startCrop, C: startCrop,
    b: () => brighten(e), B: () => brighten(e),
    i: toggleInfo, I: toggleInfo,
    f: goKeyF, F: goKeyF,
    v: openCompare, V: openCompare,
    '?': openHelp,
    // by the symbol printed on the key: QWERTY and AZERTY put - and = in different places
    // by the symbol printed on the key: QWERTY and AZERTY put - and = in different places
    '-': () => zoomTiles(-30), _: () => zoomTiles(-30),
    '=': () => zoomTiles(30), '+': () => zoomTiles(30),
    Backspace: deleteKey, Delete: deleteKey,
  };
  const fn = map[k];
  if (fn) { e.preventDefault(); fn(); }
});

function toggleInfo() {
  S.info = !S.info; store.set('info', S.info);
  renderInfo(); if (S.loupe) renderLoupe();
}
// the right panel is on screen (it hides itself on narrow windows)
const panelShown = () => S.info && innerWidth > 900;
function zoomTiles(d) {
  if (S.loupe) return;
  S.tile = clamp(S.tile + d, 100, 420);
  store.set('tile', S.tile);
  $('#grid').style.setProperty('--tile', S.tile + 'px');
  scrollToFocus();
  renderTimeline();
}

// ⌥↑ ⌥↓: in a view holding several months, the first photo of the newer / older one;
// in a single month, that month's neighbour (the big view stays open on its first photo)
function monthKey(f) {
  const m = /^(\d{4})\/([a-z]+)/i.exec(f || '');
  const mi = m ? monthNames.indexOf(m[2].toLowerCase()) : -1;
  return mi < 0 ? null : { folder: m[1] + '/' + m[2], k: +m[1] * 12 + mi };
}
function stepMonth(d) {
  const groups = new Set(S.list.map(id => groupKey(S.byId.get(id))));
  if (groups.size > 1) return jumpGroup(d);
  const cur = S.view.kind === 'folder' && monthKey(S.view.key);
  if (!cur) return toast(S.list.length ? 'Only one month here' : 'No months here');
  const months = new Map();
  for (const p of S.photos) { const m = monthKey(p.folder); if (m && S.folders.includes(m.folder)) months.set(m.folder, m.k); }
  const order = [...months].sort((a, b) => b[1] - a[1]).map(x => x[0]);   // newest first, like the grid
  const i = order.indexOf(cur.folder);
  const to = order[i + d];
  if (i < 0 || !to) return toast(d < 0 ? 'This is the newest month' : 'This is the oldest month');
  const big = S.loupe;
  setView({ kind: 'folder', key: to });
  if (big && S.list.length) openLoupe();
}

// Keys that were removed or moved on 2026-12-15 say where they went, until 2027-01-01 (then delete this)
const MOVED_UNTIL = Date.parse('2027-01-01');
function movedKey(e) {
  if (Date.now() >= MOVED_UNTIL || e.altKey || (e.ctrlKey && !e.metaKey)) return false;
  if (/^(?:Digit|Numpad)/.test(e.code)) return false;   // AZERTY's é is the 2 key, not E
  const k = (e.key.length === 1 ? e.key.normalize('NFD')[0] : e.key).toLowerCase();
  let msg = null;
  if (e.metaKey) { if (k === 'f') msg = '⌘F is now F'; else if (k === 'k') msg = '⌘K is now F'; }
  else if (e.code === 'BracketLeft' || e.code === 'BracketRight' || k === '[' || k === ']') msg = 'Months are now ⌥↑ and ⌥↓';
  else msg = {
    p: 'Places are under T now, with the tags',
    e: 'Stacks are gone: every photo shows', '/': 'Search is now F',
    o: 'Open in Preview is in the search now (F)',
    n: 'New folder is in the search now (F)', g: 'The sidebar is now F', u: 'Import is in the search now (F), or the Import button',
  }[k];
  if (!msg) return false;
  toast(msg);
  return true;
}

/* ------------------------------------------------------------------ wiring */

$('#title').addEventListener('click', () => openGo());
$('#sort').addEventListener('change', e => { S.sort = e.target.value; store.set('order', S.sort); e.target.blur(); recompute(); });
$('#importBtn').addEventListener('click', openImport);
$('#helpBtn').addEventListener('click', openHelp);

let lastScan = Date.now();
window.addEventListener('focus', async () => {
  if (Date.now() - lastScan < 3000 || S.modal) return;
  lastScan = Date.now();
  try { await api('/api/rescan'); await loadState(); } catch {}
});

const params = new URLSearchParams(location.search);
const cardSeq = +params.get('card');
// Open a specific tag combination without replacing the user's saved view or star filter.
const linkedTags = [...new Set(params.getAll('tag').filter(Boolean))];
const linkedKind = ['rediscover', 'nearby'].includes(params.get('view')) ? params.get('view') : '';
const linkedRating = Number(params.get('rating'));
const linkedView = linkedTags.length || linkedKind || params.has('q') || ratings.includes(linkedRating);
if (!cardSeq && linkedView) {
  S.view = linkedTags.length ? { kind: 'tag', key: linkedTags[0] } : { kind: linkedKind || 'all', key: '' };
  S.search = params.get('q') || '';
  S.tagFilter = linkedTags.slice(1);
  S.tagExclude = [...new Set(params.getAll('without').filter(t => t && !linkedTags.includes(t)))];
  S.minRating = ratings.includes(linkedRating) ? linkedRating : 0;
}
if (cardSeq || linkedView) history.replaceState(null, '', '/');
const linkedPhoto = !cardSeq && params.get('photo');
S.landing = !cardSeq && !linkedView && !linkedPhoto && !params.has('location');
loadState(true).then(() => {
  if (linkedPhoto) { history.replaceState(null, '', '/'); showPhoto(linkedPhoto); }
  else if (cardSeq) cardImport(cardSeq);
  else if (params.has('location')) { history.replaceState(null, '', '/'); openLocation(); }
  else if (S.migration && !store.get('tidySeen', false)) { store.set('tidySeen', true); openTidy(); }
});
