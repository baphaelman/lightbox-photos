// A shared gallery. Tap a photo to look at it; pick the ones you want, then download just those.
// Picks go back to whoever shared the gallery, under your name.
(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
    return el;
  }
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  };
  const mb = n => n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? Math.round(n / 1e6) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
  const photos = n => `${n} photo${n === 1 ? '' : 's'}`;
  const ICONS = {
    tick: '<path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
    play: '<path d="M2 1.5v13l11.5-6.5z" fill="currentColor"/>',
    x: '<path d="M3 3l10 10M13 3L3 13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    prev: '<path d="M10 3L5 8l5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    next: '<path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    down: '<path d="M8 2v9M4 7.5l4 4 4-4M3 14h10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  };
  const icon = n => { const t = document.createElement('template'); t.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[n]}</svg>`; return t.content.firstChild; };
  const touch = matchMedia('(hover: none)').matches;
  const here = location.pathname;

  let M = null, list = [], fresh = new Set();
  const F = { place: null, scene: null, who: [], picked: false };
  let picked = new Set(store.get('lb-picks:' + here, []));
  const app = $('#app');

  function toast(msg, ms = 3200) {
    document.querySelectorAll('.toast').forEach(t => t.remove());
    const t = h('div', { class: 'toast', role: 'status' }, ...[].concat(msg));
    document.body.append(t);
    setTimeout(() => t.remove(), ms);
  }

  const day = d => new Date(d + 'T12:00');
  const thisYear = d => day(d).getFullYear() === new Date().getFullYear();
  const dayHead = d => day(d).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', ...(thisYear(d) ? {} : { year: 'numeric' }) }).replace(',', '');
  const dayShort = d => day(d).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');
  function span(ds) {
    ds = ds.filter(Boolean).sort();
    if (!ds.length) return '';
    const a = day(ds[0]), b = day(ds[ds.length - 1]);
    const f = (d, o) => d.toLocaleDateString('en-GB', o);
    if (ds[0] === ds[ds.length - 1]) return f(a, { day: 'numeric', month: 'long', year: 'numeric' });
    if (a.getFullYear() !== b.getFullYear()) return `${f(a, { day: 'numeric', month: 'short', year: 'numeric' })} – ${f(b, { day: 'numeric', month: 'short', year: 'numeric' })}`;
    if (a.getMonth() === b.getMonth()) return `${a.getDate()}–${f(b, { day: 'numeric', month: 'long', year: 'numeric' })}`;
    return `${f(a, { day: 'numeric', month: 'short' })} – ${f(b, { day: 'numeric', month: 'short', year: 'numeric' })}`;
  }

  async function load() {
    try {
      const r = await fetch('manifest.json', { cache: 'no-cache' });
      if (!r.ok) throw new Error();
      M = await r.json();
    } catch {
      app.replaceChildren(h('div', { class: 'loading' }, "Couldn’t load the photos. Check your connection and try again."));
      return;
    }
    M.tags = M.tags || [];
    M.photos.forEach(p => { p.g = p.g || []; });
    const keys = new Set(M.photos.map(p => p.k));
    picked = new Set([...picked].filter(k => keys.has(k)));
    fresh = whatsNew();
    const q = new URLSearchParams(location.search);
    if (q.get('who')) F.who = q.get('who').split(',').map(Number).filter(i => M.people[i]);
    render();
    app.removeAttribute('aria-busy');
    const hp = new URLSearchParams(location.hash.slice(1));
    if (hp.has('me')) {   // opened from Lightbox: this browser is the sharer's, picks come back under their name
      store.set('lb-name', M.owner || 'Me');
      hp.delete('me');
      history.replaceState(history.state, '', location.pathname + location.search + (hp.toString() ? '#' + hp : ''));
      if (picked.size) sendPicks();
    }
    const open = hp.get('p');
    if (open) { const i = list.findIndex(p => p.k === open); if (i >= 0) view(i, true); }
  }

  // Photos added since this browser last opened the gallery. They stay new for a couple of hours,
  // so a reload doesn't make them vanish into the days below.
  function whatsNew() {
    const key = 'lb-seen:' + here, now = Date.now();
    const keys = M.photos.map(p => p.k);
    const old = store.get(key, null);
    let out = new Set();
    if (old && Array.isArray(old.known)) {
      const known = new Set(old.known);
      out = new Set(keys.filter(k => !known.has(k)));
      if (old.until > now) for (const k of old.fresh || []) if (keys.includes(k)) out.add(k);
    }
    store.set(key, { known: keys, fresh: [...out], until: now + 2 * 3600e3 });
    return out.size === M.photos.length ? new Set() : out;
  }
  function addedOn(ps) {
    const ds = [...new Set(ps.map(p => p.a).filter(Boolean))].sort();
    if (!ds.length) return '';
    return (ds.length === 1 ? 'added ' : 'added since ') + dayShort(ds[0]).split(' ').slice(1).join(' ');
  }

  function shown() {
    return M.photos.filter(p => (F.place == null || p.g.includes(F.place)) && (F.scene == null || p.g.includes(F.scene)) &&
      F.who.every(i => p.p.includes(i)) && (!F.picked || picked.has(p.k)));
  }

  function render() {
    const ps = shown();
    const newOnes = F.picked ? [] : ps.filter(p => fresh.has(p.k));
    list = [...newOnes, ...ps.filter(p => !newOnes.includes(p))];
    const total = M.photos.reduce((t, p) => t + p.s, 0);
    const head = h('header', { class: 'top' },
      h('h1', null, M.title),
      h('p', { class: 'sub' }, 'pick your pics,, make it snappy'),
      M.note ? h('p', { class: 'note' }, M.note) : null,
      h('div', { class: 'meta' },
        h('span', null, [photos(M.photos.length), span(M.photos.map(p => p.day))].filter(Boolean).join(' · ')),
        h('button', { class: 'dl-all', onclick: () => downloadZip(M.photos, 'all') }, icon('down'), 'Download all', h('small', null, mb(total)))));

    // tapping faces adds people; only photos with all of them together show
    const pickWho = i => { F.who = F.who.includes(i) ? F.who.filter(j => j !== i) : [...F.who, i]; rerender(); };
    const who = M.people.length ? h('section', { class: 'people' + (F.who.length ? ' picking' : ''), 'aria-label': 'People' },
      h('div', { class: 'faces' }, M.people.map((f, i) => h('button', {
        class: 'person' + (F.who.includes(i) ? ' on' : ''), 'aria-pressed': String(F.who.includes(i)),
        title: F.who.includes(i) ? `Take ${f.name} off` : `Show photos with ${f.name}`, onclick: () => pickWho(i) },
        h('span', { class: 'av' }, f.face ? h('img', { src: f.face, alt: '' }) : h('span', { class: 'ini' }, f.name.slice(0, 1)), h('span', { class: 'tick' }, icon('tick'))),
        h('span', { class: 'nm' }, f.name))))) : null;

    const chip = (label, on, onclick, extra) => h('button', { class: 'chip' + (on ? ' on' : '') + (extra || ''), 'aria-pressed': String(!!on), onclick }, ...[].concat(label));
    const places = M.tags.map((t, i) => [t, i]).filter(([t]) => t.kind === 'place');
    const scenes = M.tags.map((t, i) => [t, i]).filter(([t]) => t.kind === 'scene');
    const bar = h('nav', { class: 'bar', 'aria-label': 'Filter' },
      chip(['All', h('small', null, M.photos.length)], F.place == null && F.scene == null && !F.who.length && !F.picked,
        () => { Object.assign(F, { place: null, scene: null, who: [], picked: false }); rerender(); }),
      F.who.map(i => chip([M.people[i].name, icon('x')], true, () => pickWho(i), ' who')),
      places.length ? [h('span', { class: 'sep' }),
        places.map(([t, i]) => chip([t.name, h('small', null, t.n)], F.place === i, () => { F.place = F.place === i ? null : i; rerender(); }))] : null,
      scenes.length ? [h('span', { class: 'sep' }),
        scenes.map(([t, i]) => chip([t.name, h('small', null, t.n)], F.scene === i, () => { F.scene = F.scene === i ? null : i; rerender(); }))] : null);

    const sheet = ps => h('div', { class: 'sheet' }, ps.map(frame));
    const groups = new Map();
    for (const p of list.slice(newOnes.length)) {
      const d = p.day || '';
      if (!groups.has(d)) groups.set(d, []);
      groups.get(d).push(p);
    }
    const sections = [...groups].map(([d, ps]) => h('section', { class: 'day' }, h('h2', null, d ? dayHead(d) : 'No date'), sheet(ps)));
    const showAll = () => { Object.assign(F, { place: null, scene: null, who: [], picked: false }); rerender(); };
    const roll = h('div', { class: 'roll' },
      newOnes.length ? h('section', { class: 'day new' },
        h('h2', null, 'New since you last looked', h('span', null, addedOn(newOnes))), sheet(newOnes)) : null,
      sections,
      list.length ? null : h('div', { class: 'empty' }, F.picked ? 'You haven’t picked any yet. ' : 'No photos match that. ',
        h('button', { onclick: showAll }, 'Show them all')));

    app.replaceChildren(...[head, who, bar, roll].filter(Boolean));
    if (!document.querySelector('.tray')) document.body.append(h('div', { class: 'tray', role: 'region', 'aria-label': 'Your picks' }));
    paintTray();
  }
  function rerender() {
    const bar = $('.bar');
    const y = bar ? Math.min(window.scrollY, bar.offsetTop) : 0;
    render();
    window.scrollTo({ top: y });
  }

  const aspect = p => Math.min(3, Math.max(0.4, p.w / p.h));
  function frame(p) {
    const img = h('img', { src: 't/' + p.k + '.jpg', alt: '', loading: 'lazy', decoding: 'async' });
    img.addEventListener('load', () => img.classList.add('in'));
    const el = h('div', { class: 'fr', 'data-k': p.k, style: `--a:${aspect(p).toFixed(3)}` },
      h('button', { class: 'im', 'aria-label': p.v ? 'Watch this video' : 'Look at this photo', onclick: () => view(list.indexOf(p)) },
        img, p.v ? h('span', { class: 'play' }, icon('play')) : null),
      h('button', { class: 'pick', onclick: () => toggle(p) }, h('span', { class: 'dot' }, icon('tick'))));
    paintFrame(el, p);
    return el;
  }
  function paintFrame(el, p) {
    const on = picked.has(p.k);
    el.classList.toggle('on', on);
    const btn = el.querySelector('.pick');
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? 'Picked — tap to unpick' : 'Pick this one to download';
    btn.setAttribute('aria-label', on ? 'Picked' : 'Pick');
  }

  // ---------------------------------------------------------------- circling

  function toggle(p) {
    picked.has(p.k) ? picked.delete(p.k) : picked.add(p.k);
    store.set('lb-picks:' + here, [...picked]);
    const el = document.querySelector(`.fr[data-k="${p.k}"]`);
    if (el) paintFrame(el, p);
    if (F.picked && !picked.has(p.k) && !V.open) rerender();
    paintTray();
    if (V.open) paintKeep();
    if (picked.has(p.k)) firstPick();
    sendPicks();
  }

  function paintTray() {
    const tray = $('.tray');
    if (!tray) return;
    const ps = M.photos.filter(p => picked.has(p.k));
    const n = ps.length;
    tray.classList.toggle('up', n > 0 || F.picked);
    tray.replaceChildren(...[
      h('span', null, h('b', null, n), ' picked', n ? h('span', { class: 'sz hide-s' }, mb(ps.reduce((s, p) => s + p.s, 0))) : null),
      h('span', { class: 'grow' }),
      h('button', { class: 'lnk', onclick: () => { F.picked = !F.picked; rerender(); } }, F.picked ? 'Show all' : 'See them'),
      n ? h('button', { class: 'lnk hide-s', onclick: clearPicks }, 'Clear') : null,
      n ? h('button', { class: 'go', onclick: () => downloadPicked(ps) }, touch && canSave(ps) ? `Save ${n}` : `Download ${n}`) : null].filter(Boolean));
  }

  function clearPicks() {
    if (!confirm('Unpick all of them?')) return;
    picked.clear();
    store.set('lb-picks:' + here, []);
    F.picked = false;
    rerender();
    sendPicks();
  }

  // who's picking, so the person who shared the gallery knows; asked once, on the first pick.
  // A gallery made for one person (M.picker) doesn't ask: picks go under their name, unless you've
  // told this browser your own name, or said you're someone else.
  const ownName = () => store.get('lb-name', '') || '';
  const notPicker = () => store.get('lb-notpicker:' + here, false);
  const pickerName = () => M.picker && !ownName() && !notPicker() ? M.picker : '';
  function firstPick() {
    if (pickerName()) {
      if (store.get('lb-as:' + here, false)) return;
      store.set('lb-as:' + here, true);
      toast([`Picking as ${M.picker}. `, h('button', { class: 'lnk', onclick: notThem }, `Not ${M.picker}?`)], 7000);
    } else if (store.get('lb-name', null) == null) askName();
  }
  function notThem() {
    store.set('lb-notpicker:' + here, true);
    document.querySelectorAll('.toast').forEach(t => t.remove());
    askName();
  }
  function askName() {
    if ($('.back.name')) return;
    const input = h('input', { placeholder: 'Your first name', autocomplete: 'given-name', maxlength: 40 });
    const done = name => { store.set('lb-name', name); back.remove(); sendPicks(); };
    const back = h('div', { class: 'back name', onclick: e => { if (e.target === back) done(''); } },
      h('form', { class: 'pop', onsubmit: e => { e.preventDefault(); done(input.value.trim()); } },
        h('h3', null, 'What’s your name?'),
        h('p', null, `So ${M.owner || 'whoever sent this'} knows which ones you picked.`),
        input,
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'skip', onclick: () => done('') }, 'Skip'), h('button', { class: 'go' }, 'Done'))));
    document.body.append(back);
    setTimeout(() => input.focus(), 50);
  }

  let sendTimer = null;
  const visitor = () => {
    let v = store.get('lb-visitor', null);
    if (!v) { v = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join(''); store.set('lb-visitor', v); }
    return v;
  };
  const picksBody = () => JSON.stringify({ v: visitor(), name: ownName() || pickerName(), keys: [...picked] });
  function sendPicks() {
    clearTimeout(sendTimer);
    sendTimer = setTimeout(() => {
      sendTimer = null;
      fetch('picks', { method: 'POST', headers: { 'content-type': 'application/json' }, keepalive: true, body: picksBody() }).catch(() => {});
    }, 2500);
  }
  addEventListener('pagehide', () => {
    if (!sendTimer) return;
    clearTimeout(sendTimer); sendTimer = null;
    navigator.sendBeacon?.('picks', new Blob([picksBody()], { type: 'application/json' }));
  });

  // ---------------------------------------------------------------- downloads

  function go(href, name) {
    const a = h('a', { href, download: name || '' });
    document.body.append(a); a.click(); a.remove();
  }
  // phones: the share sheet saves straight to Photos, a handful of photos at a time
  const canSave = ps => !!(navigator.canShare && ps.length <= 20 && ps.every(p => !p.v || p.s < 25e6));

  function downloadPicked(ps) {
    if (touch && canSave(ps)) return saveToPhone(ps);
    downloadZip(ps, 'picks');
  }

  function downloadZip(ps, what) {
    const per = M.zipPart || 40;
    const url = part => {
      const q = new URLSearchParams();
      if (what === 'picks') q.set('k', ps.map(p => p.k).join(','));
      if (part) q.set('part', part);
      return 'zip' + (q.toString() ? '?' + q : '');
    };
    const parts = Math.ceil(ps.length / per);
    if (parts <= 1) { go(url()); toast(`Downloading ${photos(ps.length)} (${mb(ps.reduce((s, p) => s + p.s, 0))})`); return; }
    const back = h('div', { class: 'back', onclick: e => { if (e.target === back) back.remove(); } });
    back.append(h('div', { class: 'pop', role: 'dialog' },
      h('h3', null, `${photos(ps.length)}, full size`),
      h('p', null, `Split into ${parts} downloads so each one stays quick.`),
      Array.from({ length: parts }, (_, k) => {
        const chunk = ps.slice(k * per, (k + 1) * per);
        const b = h('button', { class: 'part', onclick: () => { go(url(k + 1)); b.lastChild.textContent = 'Downloading…'; } },
          h('span', null, `Part ${k + 1} `, h('small', null, ` · photos ${k * per + 1}–${k * per + chunk.length}`)),
          h('small', null, mb(chunk.reduce((s, p) => s + p.s, 0))));
        return b;
      }),
      h('div', { class: 'row' }, h('button', { class: 'go', onclick: () => back.remove() }, 'Done'))));
    document.body.append(back);
  }

  let ready = null;
  async function saveToPhone(ps) {
    const btn = $('.tray .go');
    const sig = ps.map(p => p.k).join();
    try {
      let files = ready && ready.sig === sig ? ready.files : null;
      if (!files) {
        files = [];
        for (const [i, p] of ps.entries()) {
          if (btn) btn.textContent = `Getting ${i + 1} of ${ps.length}…`;
          const blob = await (await fetch('o/' + p.o)).blob();
          files.push(new File([blob], p.n, { type: blob.type || (p.v ? 'video/mp4' : 'image/jpeg') }));
        }
        ready = { sig, files };
      }
      if (!navigator.canShare({ files })) throw new Error('no');
      try {
        await navigator.share({ files });
        ready = null;
      } catch (e) {
        // the phone wants a fresh tap after the files are ready
        if (e.name === 'NotAllowedError' && btn) { btn.textContent = `Tap to save ${ps.length}`; return; }
      }
      paintTray();
    } catch {
      paintTray();
      downloadZip(ps, 'picks');
    }
  }

  // ---------------------------------------------------------------- the big view

  const V = { i: 0, open: false, pushed: false };
  const viewer = $('#viewer');
  let strip, info, keepBtn, full;

  function view(i, fromHash) {
    if (i < 0) return;
    V.i = i;
    if (!V.open) {
      V.open = true;
      viewer.hidden = false;
      document.documentElement.style.overflow = 'hidden';
      build();
      if (!fromHash) { history.pushState({ v: 1 }, '', '#p=' + list[i].k); V.pushed = true; }
    }
    paint();
  }
  function close(fromPop) {
    if (!V.open) return;
    V.open = false;
    viewer.hidden = true;
    viewer.replaceChildren();
    document.documentElement.style.overflow = '';
    if (!fromPop && V.pushed) history.back();
    else if (!fromPop) history.replaceState(null, '', here + location.search);
    V.pushed = false;
    const k = list[V.i]?.k;
    if (F.picked) rerender();
    const el = k && document.querySelector(`.fr[data-k="${k}"] .im`);
    if (el) { el.scrollIntoView({ block: 'nearest' }); el.focus({ preventScroll: true }); }
  }
  addEventListener('popstate', () => { if (V.open) close(true); });

  function build() {
    strip = h('div', { class: 'v-strip' });
    info = h('div', { class: 'grow' });
    keepBtn = h('button', { class: 'v-keep', onclick: () => toggle(list[V.i]) });
    full = h('button', { class: 'v-full', onclick: () => { const p = list[V.i]; go('o/' + p.o, p.n); } });
    viewer.replaceChildren(
      h('div', { class: 'v-stage' }, strip),
      h('div', { class: 'v-top' }, info, h('button', { class: 'v-x', 'aria-label': 'Close', onclick: () => close() }, icon('x'))),
      h('button', { class: 'v-nav prev', 'aria-label': 'Previous', onclick: () => step(-1) }, icon('prev')),
      h('button', { class: 'v-nav next', 'aria-label': 'Next', onclick: () => step(1) }, icon('next')),
      h('div', { class: 'v-bottom' }, keepBtn, full));
  }
  function slide(p) {
    if (!p) return h('div', { class: 'v-slide' });
    if (p.v) return h('div', { class: 'v-slide' }, h('video', { src: 'o/' + p.o, controls: true, playsinline: true, preload: 'metadata', poster: 't/' + p.k + '.jpg' }));
    const img = h('img', { src: 't/' + p.k + '.jpg', alt: '', draggable: 'false' });
    const big = new Image();
    big.onload = () => { img.src = big.src; };
    big.src = 'w/' + p.k + '.jpg';
    return h('div', { class: 'v-slide' }, img);
  }
  function paintKeep() {
    const on = picked.has(list[V.i].k);
    keepBtn.classList.toggle('on', on);
    keepBtn.setAttribute('aria-pressed', String(on));
    keepBtn.replaceChildren(h('span', { class: 'ring' }, on ? icon('tick') : ''), on ? 'Picked' : 'Pick this one');
  }
  function paint() {
    const p = list[V.i];
    strip.replaceChildren(slide(list[V.i - 1]), slide(p), slide(list[V.i + 1]));
    strip.style.transition = 'none';
    strip.style.transform = 'translateX(-100%)';
    const who = p.p.map(j => M.people[j]?.name).filter(Boolean).join(', ');
    const when = p.day ? dayShort(p.day) : '';
    info.replaceChildren(h('span', { class: 'when' }, when), who ? (when ? ' · ' : '') + who : '');
    full.textContent = `Full size (${mb(p.s)})`;
    paintKeep();
    viewer.querySelector('.prev').style.visibility = V.i > 0 ? '' : 'hidden';
    viewer.querySelector('.next').style.visibility = V.i < list.length - 1 ? '' : 'hidden';
    if (V.pushed) history.replaceState({ v: 1 }, '', '#p=' + p.k);
  }
  function step(d) {
    const j = V.i + d;
    if (j < 0 || j >= list.length) { settle(); return; }
    strip.style.transition = 'transform .22s ease-out';
    strip.style.transform = `translateX(${-100 - d * 100}%)`;
    setTimeout(() => { V.i = j; paint(); }, 220);
  }
  function settle() {
    strip.style.transition = 'transform .2s ease-out';
    strip.style.transform = 'translateX(-100%)';
  }

  addEventListener('keydown', e => {
    if (!V.open) return;
    if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
    else if (e.key === 'Escape') close();
    else if (e.key === ' ' || e.key === 'k') toggle(list[V.i]);
    else return;
    e.preventDefault();
  });

  // swipe sideways to move, down to close; pinch zooms the page itself
  const T = { on: false, x: 0, y: 0, dx: 0, dy: 0, t: 0 };
  const zoomed = () => (window.visualViewport?.scale || 1) > 1.02;
  viewer.addEventListener('pointerdown', e => {
    if (e.target.closest('button, video') || !e.isPrimary || zoomed()) return;
    Object.assign(T, { on: true, x: e.clientX, y: e.clientY, dx: 0, dy: 0, t: Date.now() });
    strip.style.transition = 'none';
  });
  viewer.addEventListener('pointermove', e => {
    if (!T.on || !e.isPrimary) return;
    if (zoomed()) { T.on = false; settle(); return; }
    T.dx = e.clientX - T.x; T.dy = e.clientY - T.y;
    if (Math.abs(T.dy) > Math.abs(T.dx) && T.dy > 0) strip.style.transform = `translate(-100%, ${T.dy}px)`;
    else strip.style.transform = `translateX(calc(-100% + ${T.dx}px))`;
  });
  const end = e => {
    if (!T.on) return;
    T.on = false;
    if (Math.abs(T.dx) < 8 && Math.abs(T.dy) < 8) { settle(); return; }
    if (T.dy > 120 && Math.abs(T.dy) > Math.abs(T.dx)) { close(); return; }
    const w = viewer.clientWidth, fast = Date.now() - T.t < 300;
    if (T.dx < -w / 4 || (fast && T.dx < -40)) step(1);
    else if (T.dx > w / 4 || (fast && T.dx > 40)) step(-1);
    else settle();
  };
  viewer.addEventListener('pointerup', end);
  viewer.addEventListener('pointercancel', end);
  viewer.addEventListener('touchmove', e => { if (e.touches.length > 1) { T.on = false; settle(); } }, { passive: true });

  load();
})();
