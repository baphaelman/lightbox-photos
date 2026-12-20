/* Lightbox Phone — offline-first mobile web app with seamless two-way sync to Mac. */
(() => {
  'use strict';

  const MEDIA_CACHE = 'lightbox-media-v1';
  const PAGE_SIZE = 120;

  // ------------------------------------------------------------------ DOM helpers
  const $ = (s, r = document) => r.querySelector(s);
  const h = (tag, attrs, ...kids) => {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, v);
      }
    }
    for (const c of kids.flat(Infinity)) {
      if (c == null || c === false) continue;
      el.append(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return el;
  };

  // Small line icons (iOS-style), drawn in the button's text colour.
  const ICONS = {
    share: '<path d="M12 3v12M7.5 7.5 12 3l4.5 4.5"/><path d="M8 10H6.5A1.5 1.5 0 0 0 5 11.5v8A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-8a1.5 1.5 0 0 0-1.5-1.5H16"/>',
    trash: '<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5"/>',
  };
  const icon = name => {
    const s = h('span', { class: 'ic', 'aria-hidden': 'true' });
    s.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
    return s;
  };

  // ------------------------------------------------------------------ IndexedDB
  const DB = (() => {
    let p;
    function open() {
      if (p) return p;
      p = new Promise((res, rej) => {
        const req = indexedDB.open('lightbox-phone-v1', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
          if (!db.objectStoreNames.contains('ops')) db.createObjectStore('ops', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('uploads')) db.createObjectStore('uploads', { keyPath: 'uid' });
        };
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      return p;
    }
    async function tx(store, mode, fn) {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        const r = fn(s);
        let val;
        if (r && 'onsuccess' in r) r.onsuccess = () => { val = r.result; };
        t.oncomplete = () => res(val);
        t.onerror = () => rej(t.error);
      });
    }
    return {
      getKV: k => tx('kv', 'readonly', s => s.get(k)),
      setKV: (k, v) => tx('kv', 'readwrite', s => s.put(v, k)),
      allOps: () => tx('ops', 'readonly', s => s.getAll()),
      putOp: op => tx('ops', 'readwrite', s => s.put(op)),
      delOp: id => tx('ops', 'readwrite', s => s.delete(id)),
      allUploads: () => tx('uploads', 'readonly', s => s.getAll()),
      putUpload: u => tx('uploads', 'readwrite', s => s.put(u)),
      delUpload: uid => tx('uploads', 'readwrite', s => s.delete(uid)),
    };
  })();

  // ------------------------------------------------------------------ App state
  const S = {
    lib: null,              // raw library.json from server/cache
    ops: [],                // local IndexedDB ops (synced: false | true)
    serverOps: [],          // ops fetched from /api/pending (other tabs / pre-Mac-sync)
    uploads: [],            // local stick uploads from IndexedDB
    settings: { autoUpload: false },
    online: navigator.onLine,
    signedOut: false,       // Cloudflare's sign-in has run out: edits wait on the phone until you sign in again
    syncingOps: false,
    uploading: false,
    uploadProg: null,       // { done, total, name }
    precache: null,         // { running, done, total, abort }

    // Derived view state
    photos: [],
    byId: new Map(),
    albums: [],
    albumParent: {},
    knownTags: [],
    tagGroups: {},
    tagCategories: [],
    people: new Set(),
    places: new Set(),
    topRating: 'Hard as shit',

    // UI state
    view: { kind: 'all', key: '' },
    minRating: 0,           // 0=all, 1..4=rating>=N
    search: '',
    sort: 'newest',         // 'newest' | 'oldest'
    shown: PAGE_SIZE,
    list: [],               // filtered + sorted photo objects
    selectMode: false,
    selected: new Set(),
    loupeId: null,
    loupeClean: false,

    // Caches
    blobUrls: new Map(),    // key -> objectURL for stick photos & local edited renders
    renderUrls: new Map(),  // renderKey -> objectURL
  };

  // ------------------------------------------------------------------ Utilities
  function uid(prefix = 'op') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }
  function fmtBytes(b) {
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  function fmtDay(day) {
    if (!day) return '';
    const [y, m, d] = day.split('-').map(Number);
    if (!y || !m || !d) return day;
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }
  function fmtMonth(m) {
    if (!m) return '';
    const [y, mo] = m.split('/');
    return mo ? `${mo[0].toUpperCase()}${mo.slice(1)} ${y}` : m;
  }
  function toast(msg, action) {
    const el = h('div', { class: 'toast' },
      h('span', null, msg),
      action ? h('button', { onclick: () => { el.remove(); action.fn(); } }, action.label) : null
    );
    $('#toasts').append(el);
    setTimeout(() => el.remove(), action ? 4500 : 2400);
  }
  function toBase64Utf8(obj) {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  // ------------------------------------------------------------------ EXIF DateTimeOriginal parser (JPEG)
  async function readExifDate(file) {
    try {
      const slice = await file.slice(0, 131072).arrayBuffer();
      const v = new DataView(slice);
      if (v.byteLength < 12 || v.getUint16(0) !== 0xFFD8) return '';
      let off = 2;
      while (off + 4 < v.byteLength) {
        const marker = v.getUint16(off);
        off += 2;
        if (marker === 0xFFDA || marker === 0xFFD9) break;
        const len = v.getUint16(off);
        if (marker === 0xFFE1 && off + 8 < v.byteLength) {
          // Check "Exif\0\0"
          if (v.getUint32(off + 2) === 0x45786966 && v.getUint16(off + 6) === 0) {
            const tiff = off + 8;
            const le = v.getUint16(tiff) === 0x4949;
            const u16 = p => v.getUint16(p, le);
            const u32 = p => v.getUint32(p, le);
            const strAt = (p, n) => {
              let s = '';
              for (let i = 0; i < n && p + i < v.byteLength; i++) {
                const c = v.getUint8(p + i);
                if (!c) break;
                s += String.fromCharCode(c);
              }
              return s;
            };
            const ifd0 = tiff + u32(tiff + 4);
            let exifPtr = 0, fallback = '';
            const count0 = u16(ifd0);
            for (let i = 0; i < count0; i++) {
              const e = ifd0 + 2 + i * 12;
              if (e + 12 > v.byteLength) break;
              const tag = u16(e);
              if (tag === 0x8769) exifPtr = tiff + u32(e + 8);
              else if (tag === 0x0132) fallback = strAt(tiff + u32(e + 8), 19);
            }
            if (exifPtr && exifPtr + 2 < v.byteLength) {
              const cnt = u16(exifPtr);
              for (let i = 0; i < cnt; i++) {
                const e = exifPtr + 2 + i * 12;
                if (e + 12 > v.byteLength) break;
                const tag = u16(e);
                if (tag === 0x9003 || tag === 0x9004) {
                  const s = strAt(tiff + u32(e + 8), 19);
                  if (/^\d{4}:\d{2}:\d{2}/.test(s)) return s.slice(0, 10).replace(/:/g, '-') + s.slice(10);
                }
              }
            }
            if (/^\d{4}:\d{2}:\d{2}/.test(fallback)) return fallback.slice(0, 10).replace(/:/g, '-') + fallback.slice(10);
          }
        }
        off += len;
      }
    } catch {}
    return '';
  }

  // ------------------------------------------------------------------ Local state projection (library + uploads + ops)
  function rotateCropRect(c, dir) {
    if (!c) return null;
    const [x0, y0, x1, y1] = c;
    return dir > 0
      ? [1 - y1, x0, 1 - y0, x1]
      : [y0, 1 - x1, y1, 1 - x0];
  }

  function rebuildState() {
    const lib = S.lib || {
      photos: [], albums: [], albumParent: {}, knownTags: [],
      tagGroups: {}, tagCategories: [], people: [], places: [],
      topRating: 'Hard as shit', importedUids: {},
    };
    S.topRating = lib.topRating || 'Hard as shit';
    S.albums = [...(lib.albums || [])];
    S.albumParent = { ...(lib.albumParent || {}) };
    S.knownTags = [...(lib.knownTags || [])];
    S.tagGroups = JSON.parse(JSON.stringify(lib.tagGroups || {}));
    S.tagCategories = JSON.parse(JSON.stringify(lib.tagCategories || []));
    S.people = new Set(lib.people || []);
    S.places = new Set(lib.places || []);

    const byId = new Map();
    const list = [];
    for (const raw of (lib.photos || [])) {
      const p = {
        ...raw,
        tags: [...(raw.tags || [])],
        albums: [...(raw.albums || [])],
        crop: raw.crop ? [...raw.crop] : null,
        _origCrop: raw.crop ? [...raw.crop] : null,
        _deltaRot: 0,
        _cropDirty: false,
        _trashed: false,
        _stick: false,
      };
      byId.set(p.id, p);
      list.push(p);
    }

    // Add local stick uploads not yet in library.json
    const imported = lib.importedUids || {};
    for (const u of S.uploads) {
      if (imported[u.uid]) continue;
      const p = {
        id: u.uid,
        tk: u.uid,
        name: u.name,
        folder: u.month || 'From stick',
        month: u.month || '',
        kind: u.kind || 'image',
        v: null,
        date: u.date || '',
        day: u.day || '',
        camera: 'From stick',
        rating: 0,
        tags: [],
        albums: [],
        crop: null,
        _origCrop: null,
        u: false,
        w: u.w || 4,
        h: u.h || 3,
        fw: u.w || 4,
        fh: u.h || 3,
        seen: false,
        canRotate: u.kind === 'image',
        canCrop: u.kind === 'image',
        _deltaRot: 0,
        _cropDirty: false,
        _trashed: false,
        _stick: true,
        _upload: u,
      };
      byId.set(p.id, p);
      list.push(p);
    }

    // Merge server pending ops + local ops in chronological order (deduped by id)
    const opMap = new Map();
    for (const op of S.serverOps) if (op && op.id) opMap.set(op.id, op);
    for (const op of S.ops) if (op && op.id) opMap.set(op.id, op);
    const allOps = [...opMap.values()].sort((a, b) => (a.at || 0) - (b.at || 0));

    for (const op of allOps) {
      if (op.op === 'createAlbum') {
        const name = String(op.name || '').trim();
        if (name && !S.albums.some(a => a.toLowerCase() === name.toLowerCase())) {
          S.albums.push(name);
          if (op.parent) S.albumParent[name] = op.parent;
        }
        continue;
      }
      if (op.op === 'createTag') {
        const name = String(op.name || '').trim().toLowerCase();
        if (name && !S.knownTags.some(t => t.toLowerCase() === name)) {
          S.knownTags.push(name);
          if (op.category) {
            let cat = S.tagCategories.find(c => c.name === op.category);
            if (!cat) { cat = { name: op.category, tags: [] }; S.tagCategories.push(cat); }
            if (!cat.tags.includes(name)) cat.tags.push(name);
            if (op.category === 'Places') S.places.add(name);
            if (op.category === 'People') S.people.add(name);
          }
        }
        continue;
      }
      let pid = op.photoId;
      if (pid && imported[pid]) pid = imported[pid];
      const p = byId.get(pid);
      if (!p) continue;

      if (op.op === 'rate') {
        p.rating = op.value;
        p.seen = true;
      } else if (op.op === 'addTag') {
        const t = String(op.tag || '').trim().toLowerCase();
        if (t && !p.tags.includes(t)) p.tags.push(t);
        if (t && !S.knownTags.includes(t)) S.knownTags.push(t);
      } else if (op.op === 'removeTag') {
        const t = String(op.tag || '').trim().toLowerCase();
        p.tags = p.tags.filter(x => x !== t);
      } else if (op.op === 'setPlace') {
        const pl = String(op.place || '').trim().toLowerCase();
        p.tags = p.tags.filter(x => !S.places.has(x));
        if (pl) {
          p.tags.push(pl);
          S.places.add(pl);
          if (!S.knownTags.includes(pl)) S.knownTags.push(pl);
        }
      } else if (op.op === 'addAlbum') {
        const a = String(op.album || '').trim();
        if (a && !p.albums.includes(a)) p.albums.push(a);
        if (a && !S.albums.includes(a)) S.albums.push(a);
      } else if (op.op === 'removeAlbum') {
        const fam = albumFamily(op.album);
        p.albums = p.albums.filter(x => !fam.has(x));
      } else if (op.op === 'rotate') {
        const d = op.dir > 0 ? 1 : -1;
        p._deltaRot = (p._deltaRot + (d > 0 ? 90 : 270)) % 360;
        p.crop = rotateCropRect(p.crop, d);
        [p.w, p.h] = [p.h, p.w];
        [p.fw, p.fh] = [p.fh, p.fw];
      } else if (op.op === 'crop') {
        p.crop = op.crop ? [...op.crop] : null;
        p._cropDirty = true;
        if (p.crop) {
          p.w = Math.max(1, Math.round(p.fw * (p.crop[2] - p.crop[0])));
          p.h = Math.max(1, Math.round(p.fh * (p.crop[3] - p.crop[1])));
        } else {
          p.w = p.fw; p.h = p.fh;
        }
      } else if (op.op === 'trash') {
        p._trashed = true;
      }
    }

    S.albums.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    S.photos = list.filter(p => !p._trashed);
    S.byId = new Map(S.photos.map(p => [p.id, p]));
  }

  function albumFamily(name) {
    const out = new Set([name]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const a of S.albums) {
        if (!out.has(a) && out.has(S.albumParent[a])) { out.add(a); changed = true; }
      }
    }
    return out;
  }

  function tagFamily(tag) {
    const out = new Set();
    const todo = [tag];
    while (todo.length) {
      const t = todo.pop();
      if (out.has(t)) continue;
      out.add(t);
      for (const m of (S.tagGroups[t] || [])) todo.push(m);
      if (t === 'people') for (const p of S.people) todo.push(p);
    }
    return out;
  }

  // ------------------------------------------------------------------ Recording ops + syncing
  async function addOps(newOps) {
    const now = Date.now();
    for (let i = 0; i < newOps.length; i++) {
      const op = { id: uid('op'), at: now + i, synced: false, ...newOps[i] };
      S.ops.push(op);
      await DB.putOp(op);
    }
    rebuildState();
    renderAll();
    scheduleOpSync();
  }

  let syncTimer = null;
  function scheduleOpSync() {
    clearTimeout(syncTimer);
    if (!S.online) return;
    syncTimer = setTimeout(() => syncOps(), 600);
  }

  // Cloudflare Access guards the app. When the phone's sign-in has run out, every request gets a redirect to
  // the sign-in page instead of an answer (fetches use redirect: 'manual' to see it). Never take that for success.
  function signInNeeded(r) {
    return r.type === 'opaqueredirect' || r.status === 401 || r.status === 403;
  }
  function setSignedOut(v) {
    if (S.signedOut === v) return;
    S.signedOut = v;
    renderSyncPill();
  }
  function signIn() {
    // the service worker lets this through to Cloudflare's sign-in page, which comes back here afterwards
    location.assign('./?signin=' + Date.now());
  }

  async function syncOps() {
    if (S.syncingOps || !navigator.onLine) return;
    const unsynced = S.ops.filter(o => !o.synced);
    if (!unsynced.length) return;
    S.syncingOps = true;
    renderSyncPill();
    try {
      const payload = unsynced.map(({ synced, ...rest }) => rest);
      const r = await fetch('./api/ops', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ batchId: uid('b'), ops: payload }),
      });
      if (signInNeeded(r)) { setSignedOut(true); return; }
      const j = r.ok ? await r.json().catch(() => null) : null;
      // only an exact "saved them all" counts: anything else keeps the edits on the phone for next time
      if (!j || j.ok !== true || j.saved !== payload.length) throw new Error(`not saved (HTTP ${r.status})`);
      setSignedOut(false);
      for (const op of unsynced) {
        op.synced = true;
        await DB.putOp(op);
      }
    } catch (err) {
      console.warn('op sync deferred:', err);
    } finally {
      S.syncingOps = false;
      renderSyncPill();
    }
  }

  async function refreshFromServer(showToast = false) {
    if (!navigator.onLine) {
      if (showToast) toast('Offline — changes are saved on your phone');
      return;
    }
    await syncOps();
    try {
      const [libRes, pendRes] = await Promise.all([
        fetch('./library.json', { cache: 'no-cache' }),
        fetch('./api/pending', { cache: 'no-cache', redirect: 'manual' }),
      ]);
      if (signInNeeded(pendRes)) {
        setSignedOut(true);
        if (showToast) toast('Sign in to sync. Your changes are kept on this phone.');
        return;
      }
      if (libRes.ok) {
        const lib = await libRes.json();
        if (lib && Array.isArray(lib.photos)) {
          S.lib = lib;
          await DB.setKV('library', lib);
        }
      }
      const pend = pendRes.ok ? await pendRes.json() : null;
      if (pend && Array.isArray(pend.ops)) {
        setSignedOut(false);
        S.serverOps = Array.isArray(pend.ops) ? pend.ops : [];
        await DB.setKV('serverOps', S.serverOps);

        // Prune local ops that were synced AND are no longer pending in KV (Mac already applied & deployed them!)
        const pendingIds = new Set(S.serverOps.map(o => o.id));
        const keep = [];
        for (const op of S.ops) {
          if (op.synced && !pendingIds.has(op.id)) {
            await DB.delOp(op.id);
          } else {
            keep.push(op);
          }
        }
        S.ops = keep;

        // Reconcile uploaded stick photos:
        // 1. If Mac already imported uid into library.json, delete from local IndexedDB to free space!
        // 2. If uid is in KV uploads list, ensure status is 'uploaded'.
        const imported = (S.lib && S.lib.importedUids) || {};
        const inCloud = new Set((pend.uploads || []).map(u => u.uid));
        const keepUp = [];
        for (const u of S.uploads) {
          if (imported[u.uid]) {
            await DB.delUpload(u.uid);
          } else {
            if (inCloud.has(u.uid) && u.status !== 'uploaded') {
              u.status = 'uploaded';
              await DB.putUpload(u);
            }
            keepUp.push(u);
          }
        }
        S.uploads = keepUp;
      }
      rebuildState();
      renderAll();
      if (showToast) toast('Synced');
    } catch (err) {
      console.warn('refresh error:', err);
      if (showToast) toast('Couldn’t reach Cloudflare right now');
    }
  }

  // ------------------------------------------------------------------ Image URLs + live rotated/cropped rendering
  function stickThumbUrl(u) {
    const k = 'st:' + u.uid;
    if (!S.blobUrls.has(k)) S.blobUrls.set(k, URL.createObjectURL(u.thumbBlob || u.blob));
    return S.blobUrls.get(k);
  }
  function stickPreviewUrl(u) {
    const k = 'sp:' + u.uid;
    if (!S.blobUrls.has(k)) S.blobUrls.set(k, URL.createObjectURL(u.previewBlob || u.blob));
    return S.blobUrls.get(k);
  }
  function baseImgUrl(p, size = 'w') {
    if (p._stick) return size === 't' ? stickThumbUrl(p._upload) : stickPreviewUrl(p._upload);
    if (size === 'u') return p.u ? `./u/${p.tk}.jpg` : `./w/${p.tk}.jpg`;
    return `./${size}/${p.tk}.jpg`;
  }
  function needsLocalRender(p) {
    return p.kind === 'image' && (p._deltaRot !== 0 || p._cropDirty);
  }
  function renderKey(p, maxDim) {
    return `${p.id}|${p._deltaRot}|${p.crop ? p.crop.map(n => n.toFixed(4)).join(',') : 'none'}|${maxDim}`;
  }
  function loadImage(src) {
    return new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = rej;
      im.src = src;
    });
  }
  async function renderedUrl(p, maxDim = 1600) {
    if (!needsLocalRender(p)) return baseImgUrl(p, maxDim <= 512 ? 't' : 'w');
    const rk = renderKey(p, maxDim);
    if (S.renderUrls.has(rk)) return S.renderUrls.get(rk);
    const src = p._cropDirty ? baseImgUrl(p, 'u') : baseImgUrl(p, maxDim <= 512 ? 't' : 'w');
    const im = await loadImage(src);
    const rot = p._deltaRot;
    const rw = (rot === 90 || rot === 270) ? im.naturalHeight : im.naturalWidth;
    const rh = (rot === 90 || rot === 270) ? im.naturalWidth : im.naturalHeight;

    // First draw rotated full frame
    const full = document.createElement('canvas');
    const scale0 = Math.min(1, maxDim / Math.max(rw, rh, 1));
    full.width = Math.max(1, Math.round(rw * scale0));
    full.height = Math.max(1, Math.round(rh * scale0));
    const ctx0 = full.getContext('2d');
    ctx0.translate(full.width / 2, full.height / 2);
    ctx0.rotate((rot * Math.PI) / 180);
    const dw = (rot === 90 || rot === 270) ? full.height : full.width;
    const dh = (rot === 90 || rot === 270) ? full.width : full.height;
    ctx0.drawImage(im, -dw / 2, -dh / 2, dw, dh);

    let outCanvas = full;
    if (p._cropDirty && p.crop) {
      const [x0, y0, x1, y1] = p.crop;
      const sx = Math.round(x0 * full.width), sy = Math.round(y0 * full.height);
      const sw = Math.max(1, Math.round((x1 - x0) * full.width));
      const sh = Math.max(1, Math.round((y1 - y0) * full.height));
      outCanvas = document.createElement('canvas');
      outCanvas.width = sw; outCanvas.height = sh;
      outCanvas.getContext('2d').drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
    }
    const blob = await new Promise(r => outCanvas.toBlob(r, 'image/jpeg', 0.88));
    const url = URL.createObjectURL(blob);
    S.renderUrls.set(rk, url);
    return url;
  }

  // ------------------------------------------------------------------ Stick Import & Wi-Fi Upload Queue
  const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];

  async function makeResizedBlob(img, maxDim, quality) {
    const w = img.naturalWidth || img.width || 1;
    const h = img.naturalHeight || img.height || 1;
    const sc = Math.min(1, maxDim / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * sc));
    c.height = Math.max(1, Math.round(h * sc));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return new Promise(r => c.toBlob(r, 'image/jpeg', quality));
  }

  async function importFromStick(files) {
    const arr = [...files].filter(f => f && f.size > 0);
    if (!arr.length) return;
    toast(`Importing ${arr.length} file${arr.length === 1 ? '' : 's'}…`);
    let added = 0, skipped = 0;

    // Existing photo keys (name + day) for duplicate detection
    const have = new Set(S.photos.map(p => `${p.name.toLowerCase()}|${(p.date || '').slice(0, 10)}`));

    for (const file of arr) {
      const isVideo = file.type.startsWith('video/') || /\.(mov|mp4|m4v|mpg|mpeg|avi)$/i.test(file.name);
      let date = !isVideo ? await readExifDate(file) : '';
      if (!date && file.lastModified) {
        const d = new Date(file.lastModified);
        const pad = n => String(n).padStart(2, '0');
        date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      }
      const day = date ? date.slice(0, 10) : '';
      const key = `${file.name.toLowerCase()}|${day}`;
      if (have.has(key)) { skipped++; continue; }
      have.add(key);

      let w = 4, h_ = 3, thumbBlob = null, previewBlob = null;
      if (!isVideo) {
        try {
          const tmpUrl = URL.createObjectURL(file);
          const im = await loadImage(tmpUrl);
          URL.revokeObjectURL(tmpUrl);
          w = im.naturalWidth || 4;
          h_ = im.naturalHeight || 3;
          thumbBlob = await makeResizedBlob(im, 512, 0.80);
          previewBlob = await makeResizedBlob(im, 1600, 0.86);
        } catch {}
      }

      const [yr, mo] = day ? day.split('-').map(Number) : [new Date().getFullYear(), new Date().getMonth() + 1];
      const rec = {
        uid: uid('u'),
        name: file.name,
        size: file.size,
        type: file.type || (isVideo ? 'video/mp4' : 'image/jpeg'),
        lastModified: file.lastModified || Date.now(),
        date,
        day,
        month: yr && mo ? `${yr}/${MONTHS[mo - 1]}` : '',
        kind: isVideo ? 'video' : 'image',
        w, h: h_,
        blob: file,
        thumbBlob,
        previewBlob,
        status: 'queued',
        uploadedAt: null,
        error: null,
      };
      await DB.putUpload(rec);
      S.uploads.push(rec);
      added++;
    }

    rebuildState();
    if (added) {
      S.view = { kind: 'stick', key: '' };
      S.shown = PAGE_SIZE;
    }
    renderAll();
    if (added) {
      toast(`Queued ${added} photo${added === 1 ? '' : 's'} from stick${skipped ? ` (${skipped} already in Lightbox)` : ''}`);
      if (S.settings.autoUpload && navigator.onLine) uploadQueuedStickPhotos();
    } else if (skipped) {
      toast(`All ${skipped} already in Lightbox`);
    }
  }

  async function uploadQueuedStickPhotos() {
    if (S.uploading) return;
    if (!navigator.onLine) {
      toast('Connect to Wi-Fi first to upload stick photos');
      return;
    }
    const todo = S.uploads.filter(u => u.status === 'queued' && !S.ops.some(o => o.op === 'trash' && o.photoId === u.uid));
    if (!todo.length) {
      toast('No stick photos waiting to upload');
      return;
    }

    S.uploading = true;
    S.uploadProg = { done: 0, total: todo.length, name: '' };
    renderAll();

    let wakeLock = null;
    try {
      if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
    } catch {}

    let okCount = 0, fullErr = false;
    try {
      for (const u of todo) {
        if (!navigator.onLine) break;
        S.uploadProg = { done: okCount, total: todo.length, name: u.name };
        renderQueueBanner();
        renderSyncPill();

        const meta = {
          uid: u.uid, name: u.name, size: u.size,
          date: u.date, lastModified: u.lastModified, contentType: u.type,
        };
        let r;
        try {
          r = await fetch('./api/upload', {
            method: 'POST',
            redirect: 'manual',
            headers: {
              'content-type': 'application/octet-stream',
              'x-photo-meta': toBase64Utf8(meta),
            },
            body: u.blob,
          });
        } catch (err) {
          console.warn('upload deferred:', err);
          break;      // no connection: the rest stay queued
        }
        if (signInNeeded(r)) {
          setSignedOut(true);
          break;
        }
        if (r.status === 507) {
          fullErr = true;
          u.error = 'Cloud inbox full';
          await DB.putUpload(u);
          break;
        }
        const j = await r.json().catch(() => ({}));
        if (!r.ok || j.ok !== true || j.uid !== u.uid) {
          u.error = j.error || `HTTP ${r.status}`;
          await DB.putUpload(u);
          continue;
        }
        u.status = 'uploaded';
        u.uploadedAt = new Date().toISOString();
        u.error = null;
        await DB.putUpload(u);
        okCount++;
      }
      // Push any edits made on these stick photos right alongside them
      await syncOps();
    } finally {
      if (wakeLock) wakeLock.release().catch(() => {});
      S.uploading = false;
      S.uploadProg = null;
      rebuildState();
      renderAll();
    }

    if (fullErr) {
      toast(`Uploaded ${okCount}; inbox is full — open Lightbox on your Mac to pull these down first`);
    } else if (okCount) {
      toast(`Uploaded ${okCount} photo${okCount === 1 ? '' : 's'} — your Mac will pull them automatically`);
    }
  }

  // ------------------------------------------------------------------ Filtering & sorting
  function matchesView(p) {
    const v = S.view;
    if (v.kind === 'all') return true;
    if (v.kind === 'unseen') return !p.seen;
    if (v.kind === 'top') return p.rating === 4;
    if (v.kind === 'rejected') return p.rating === -1;
    if (v.kind === 'stick') return p._stick;
    if (v.kind === 'album') {
      const fam = albumFamily(v.key);
      return p.albums.some(a => fam.has(a));
    }
    if (v.kind === 'tag') {
      const fam = tagFamily(v.key);
      return p.tags.some(t => fam.has(t));
    }
    if (v.kind === 'month') return p.month === v.key;
    return true;
  }

  function computeList() {
    const q = S.search.trim().toLowerCase();
    const terms = q ? q.split(/\s+/) : [];
    const out = S.photos.filter(p => {
      if (!matchesView(p)) return false;
      if (S.view.kind !== 'rejected' && p.rating === -1) return false;
      if (S.minRating > 0 && p.rating < S.minRating) return false;
      if (terms.length) {
        const hay = `${p.name} ${p.day} ${p.month} ${p.camera} ${p.tags.join(' ')} ${p.albums.join(' ')}`.toLowerCase();
        if (!terms.every(t => hay.includes(t))) return false;
      }
      return true;
    });
    out.sort((a, b) => {
      const da = (a.date || a.day || '0') + '|' + a.name;
      const db = (b.date || b.day || '0') + '|' + b.name;
      return S.sort === 'newest' ? db.localeCompare(da) : da.localeCompare(db);
    });
    S.list = out;
  }

  function viewTitleText() {
    const v = S.view;
    if (v.kind === 'all') return 'All photos';
    if (v.kind === 'unseen') return 'Unseen';
    if (v.kind === 'top') return S.topRating;
    if (v.kind === 'rejected') return 'Rejected';
    if (v.kind === 'stick') return 'From stick';
    if (v.kind === 'album') return v.key;
    if (v.kind === 'tag') return v.key;
    if (v.kind === 'month') return fmtMonth(v.key);
    return 'Lightbox';
  }

  // ------------------------------------------------------------------ Rendering: Topbar, Filters, Banner, Grid
  function renderSyncPill() {
    const pill = $('#syncPill');
    const unsyncedOps = S.ops.filter(o => !o.synced).length;
    const queuedUp = S.uploads.filter(u => u.status === 'queued').length;
    const inCloudUp = S.uploads.filter(u => u.status === 'uploaded').length;
    pill.className = 'pill';
    let label = 'Synced';
    if (S.uploading && S.uploadProg) {
      pill.classList.add('busy');
      label = `Uploading ${S.uploadProg.done + 1}/${S.uploadProg.total}`;
    } else if (S.syncingOps) {
      pill.classList.add('busy');
      label = 'Syncing…';
    } else if (!S.online) {
      pill.classList.add('offline');
      const n = unsyncedOps + queuedUp;
      label = n ? `Offline · ${n}` : 'Offline';
    } else if (S.signedOut) {
      pill.classList.add('pending');
      const n = unsyncedOps + queuedUp;
      label = n ? `Sign in to sync · ${n}` : 'Sign in to sync';
    } else if (queuedUp) {
      pill.classList.add('pending');
      label = `${queuedUp} queued`;
    } else if (unsyncedOps) {
      pill.classList.add('pending');
      label = `${unsyncedOps} pending`;
    } else if (inCloudUp || S.serverOps.length) {
      pill.classList.add('pending');
      label = 'Waiting for Mac';
    }
    pill.innerHTML = '';
    pill.append(h('span', { class: 'dot' }), label);
  }

  function renderStarStrip() {
    const el = $('#starStrip');
    el.innerHTML = '';
    const opts = [
      { v: 1, lbl: '★+' },
      { v: 2, lbl: '★★+' },
      { v: 3, lbl: '★★★+' },
      { v: 4, lbl: S.topRating },
    ];
    for (const o of opts) {
      el.append(h('button', {
        class: 'chip-btn star' + (S.minRating === o.v ? ' on' : ''),
        onclick: () => { S.minRating = S.minRating === o.v ? 0 : o.v; S.shown = PAGE_SIZE; renderAll(); },
      }, o.lbl));
    }
    $('#sortBtn').textContent = S.sort === 'newest' ? 'Newest' : 'Oldest';
    $('#selectBtn').classList.toggle('on', S.selectMode);
    $('#selectBtn').textContent = S.selectMode ? 'Done' : 'Select';
  }

  function renderQueueBanner() {
    const el = $('#queueBanner');
    const queued = S.uploads.filter(u => u.status === 'queued');
    const uploaded = S.uploads.filter(u => u.status === 'uploaded');
    if (!queued.length && !S.uploading && !uploaded.length) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.innerHTML = '';
    if (S.uploading && S.uploadProg) {
      const pct = Math.round((S.uploadProg.done / Math.max(1, S.uploadProg.total)) * 100);
      el.append(
        h('div', { class: 'qb-text' },
          h('strong', null, `Uploading ${S.uploadProg.done + 1} of ${S.uploadProg.total}…`),
          h('span', { class: 'qb-sub' }, S.uploadProg.name),
          h('div', { class: 'qb-bar' }, h('div', { class: 'qb-fill', style: { width: pct + '%' } })),
        )
      );
      return;
    }
    if (queued.length) {
      const bytes = queued.reduce((s, u) => s + (u.size || 0), 0);
      el.append(
        h('div', { class: 'qb-text' },
          h('strong', null, `${queued.length} stick photo${queued.length === 1 ? '' : 's'} queued (${fmtBytes(bytes)})`),
          h('span', { class: 'qb-sub' }, S.online ? 'Ready to upload on Wi-Fi — edit them now or anytime' : 'Saved on phone — waiting for internet'),
        ),
        h('button', {
          class: 'btn primary small',
          disabled: !S.online,
          onclick: () => uploadQueuedStickPhotos(),
        }, 'Upload')
      );
      return;
    }
    if (uploaded.length) {
      el.append(
        h('div', { class: 'qb-text' },
          h('strong', null, `${uploaded.length} stick photo${uploaded.length === 1 ? '' : 's'} waiting for your Mac`),
          h('span', { class: 'qb-sub' }, 'Next time your Mac opens, Lightbox pulls them in automatically'),
        )
      );
    }
  }

  function renderGrid() {
    computeList();
    $('#viewTitle').textContent = viewTitleText();
    $('#viewCount').textContent = S.list.length ? S.list.length.toLocaleString() : '';

    const grid = $('#grid');
    const empty = $('#emptyState');
    const more = $('#loadMoreWrap');
    grid.innerHTML = '';

    if (!S.list.length) {
      empty.hidden = false;
      more.hidden = true;
      empty.innerHTML = '';
      empty.append(
        h('h2', null, S.lib ? 'No photos match' : 'Loading Lightbox…'),
        h('p', null, S.lib ? 'Try clearing a filter, or tap + to import from a stick.' : 'Syncing your library…'),
      );
      return;
    }
    empty.hidden = true;

    const slice = S.list.slice(0, S.shown);
    const frag = document.createDocumentFragment();
    for (const p of slice) {
      const sel = S.selected.has(p.id);
      const img = h('img', { loading: 'lazy', decoding: 'async', alt: p.name });
      if (needsLocalRender(p)) {
        renderedUrl(p, 512).then(u => { img.src = u; }).catch(() => { img.src = baseImgUrl(p, 't'); });
      } else {
        img.src = baseImgUrl(p, 't');
      }

      let badge = null;
      if (p.rating === 4) badge = h('span', { class: 't-top' }, S.topRating);
      else if (p.rating > 0) badge = h('span', { class: 't-stars' }, '★'.repeat(p.rating));
      else if (p.rating === -1) badge = h('span', { class: 't-rej' }, '✕');

      const tile = h('div', {
        class: 'tile' + (sel ? ' selected' : ''),
        onclick: () => {
          if (S.selectMode) toggleSelect(p.id);
          else openLoupe(p.id);
        },
      },
        img,
        S.selectMode ? h('div', { class: 'sel-check' }, sel ? '✓' : '') : null,
        p.kind !== 'image' ? h('span', { class: 't-vid' }, 'VIDEO') : null,
        p._stick ? h('span', { class: 't-stick' }, p._upload.status === 'uploaded' ? 'In cloud' : 'Stick') : null,
        badge ? h('div', { class: 't-badges' }, badge) : null,
      );
      frag.append(tile);
    }
    grid.append(frag);

    more.hidden = S.list.length <= S.shown;
    if (!more.hidden) {
      $('#loadMoreBtn').textContent = `Show more (${S.list.length - S.shown} remaining)`;
    }
  }

  function renderSelectBar() {
    const bar = $('#selectBar');
    bar.hidden = !S.selectMode;
    if (!S.selectMode) return;
    const n = S.selected.size;
    $('#selectCount').textContent = `${n} selected`;
    for (const id of ['#selRate', '#selTag', '#selAlbum', '#selTrash']) {
      $(id).disabled = n === 0;
    }
  }

  function toggleSelect(id) {
    if (S.selected.has(id)) S.selected.delete(id);
    else S.selected.add(id);
    renderGrid();
    renderSelectBar();
  }

  function renderAll() {
    renderSyncPill();
    renderStarStrip();
    renderQueueBanner();
    renderGrid();
    renderSelectBar();
    if (S.loupeId) renderLoupe();
  }

  // ------------------------------------------------------------------ Navigation Drawer
  function openDrawer() {
    const dr = $('#drawer');
    dr.innerHTML = '';
    const nonRej = S.photos.filter(p => p.rating !== -1);
    const stickCnt = nonRej.filter(p => p._stick).length;
    const unseenCnt = nonRej.filter(p => !p.seen).length;
    const topCnt = nonRej.filter(p => p.rating === 4).length;
    const rejCnt = S.photos.filter(p => p.rating === -1).length;

    const pick = (kind, key = '') => () => {
      S.view = { kind, key };
      S.shown = PAGE_SIZE;
      closeDrawer();
      renderAll();
      $('#gridWrap').scrollTop = 0;
    };
    const isOn = (kind, key = '') => S.view.kind === kind && S.view.key === key;

    const item = (label, cnt, kind, key = '', sub = false) => h('button', {
      class: 'dr-item' + (isOn(kind, key) ? ' on' : '') + (sub ? ' sub' : ''),
      onclick: pick(kind, key),
    }, h('span', null, label), h('span', { class: 'cnt' }, cnt));

    dr.append(
      h('div', { class: 'dr-head' },
        h('div', { class: 'dr-brand' }, h('img', { src: './icon-192.png', alt: '' }), 'Lightbox'),
        h('button', { class: 'btn primary small', onclick: () => { closeDrawer(); $('#stickInput').click(); } }, '+ From stick'),
      ),
      item('All photos', nonRej.length, 'all'),
      unseenCnt ? item('Unseen', unseenCnt, 'unseen') : null,
      topCnt ? item(S.topRating, topCnt, 'top') : null,
      stickCnt ? item('From stick', stickCnt, 'stick') : null,
      rejCnt ? item('Rejected', rejCnt, 'rejected') : null,
    );

    // Albums (top-level then children)
    dr.append(h('div', { class: 'dr-sec' }, 'Albums'));
    const topAlbums = S.albums.filter(a => !S.albumParent[a]);
    const renderAlbumTree = (a, depth = 0) => {
      const fam = albumFamily(a);
      const cnt = nonRej.filter(p => p.albums.some(x => fam.has(x))).length;
      dr.append(item(a, cnt, 'album', a, depth > 0));
      for (const ch of S.albums.filter(x => S.albumParent[x] === a)) renderAlbumTree(ch, depth + 1);
    };
    for (const a of topAlbums) renderAlbumTree(a, 0);

    // Tags by category
    dr.append(h('div', { class: 'dr-sec' }, 'Tags'));
    const tagCounts = new Map();
    const allTagNames = new Set(S.knownTags);
    for (const p of nonRej) for (const t of p.tags) allTagNames.add(t);
    for (const t of allTagNames) {
      const fam = tagFamily(t);
      const cnt = nonRej.filter(p => p.tags.some(x => fam.has(x))).length;
      if (cnt > 0) tagCounts.set(t, cnt);
    }
    const placed = new Set();
    for (const cat of S.tagCategories) {
      const tags = (cat.tags || []).filter(t => tagCounts.has(t));
      if (!tags.length) continue;
      dr.append(h('div', { class: 'dr-cat' }, cat.name));
      const wrap = h('div', { class: 'dr-tags' });
      for (const t of tags) {
        placed.add(t);
        wrap.append(h('button', {
          class: 'dr-tag' + (isOn('tag', t) ? ' on' : ''),
          onclick: pick('tag', t),
        }, t, h('span', null, tagCounts.get(t))));
      }
      dr.append(wrap);
    }
    const otherTags = [...tagCounts.keys()].filter(t => !placed.has(t)).sort((a, b) => tagCounts.get(b) - tagCounts.get(a));
    if (otherTags.length) {
      dr.append(h('div', { class: 'dr-cat' }, 'Other'));
      const wrap = h('div', { class: 'dr-tags' });
      for (const t of otherTags) {
        wrap.append(h('button', {
          class: 'dr-tag' + (isOn('tag', t) ? ' on' : ''),
          onclick: pick('tag', t),
        }, t, h('span', null, tagCounts.get(t))));
      }
      dr.append(wrap);
    }

    // Months
    const months = new Map();
    for (const p of nonRej) if (p.month) months.set(p.month, (months.get(p.month) || 0) + 1);
    const mList = [...months.entries()].sort((a, b) => {
      const [ya, ma] = a[0].split('/'), [yb, mb] = b[0].split('/');
      return (Number(yb) - Number(ya)) || (MONTHS.indexOf(mb) - MONTHS.indexOf(ma));
    });
    if (mList.length) {
      dr.append(h('div', { class: 'dr-sec' }, 'Months'));
      for (const [m, c] of mList) dr.append(item(fmtMonth(m), c, 'month', m));
    }

    $('#drawerBackdrop').hidden = false;
    dr.hidden = false;
  }

  function closeDrawer() {
    $('#drawerBackdrop').hidden = true;
    $('#drawer').hidden = true;
  }

  // ------------------------------------------------------------------ Loupe (Full-screen photo viewer & editor)
  function openLoupe(id) {
    S.loupeId = id;
    S.loupeClean = false;
    $('#loupe').hidden = false;
    renderLoupe();
  }
  function closeLoupe() {
    S.loupeId = null;
    $('#loupe').hidden = true;
    $('#loupe').innerHTML = '';
  }

  function stepLoupe(delta) {
    const ix = S.list.findIndex(p => p.id === S.loupeId);
    if (ix < 0) return;
    const nxt = S.list[ix + delta];
    if (nxt) {
      S.loupeId = nxt.id;
      renderLoupe();
    }
  }

  async function shareOrSavePhoto(p) {
    try {
      const url = p.kind === 'image' ? await renderedUrl(p, 2400) : (p._stick ? URL.createObjectURL(p._upload.blob) : `./v/${p.v}`);
      const res = await fetch(url);
      const blob = await res.blob();
      const file = new File([blob], p.name, { type: blob.type || 'image/jpeg' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: p.name });
        return;
      }
      const a = h('a', { href: URL.createObjectURL(blob), download: p.name });
      a.click();
    } catch (e) {
      if (e && e.name !== 'AbortError') toast('Couldn’t save photo');
    }
  }

  async function trashPhotos(ids) {
    // If any are un-uploaded local stick photos, just drop them locally without even queuing
    const localOnly = [];
    const opList = [];
    for (const id of ids) {
      const p = S.byId.get(id);
      if (!p) continue;
      if (p._stick && p._upload.status === 'queued') {
        localOnly.push(p._upload);
      } else {
        opList.push({ op: 'trash', photoId: id });
      }
    }
    for (const u of localOnly) {
      S.uploads = S.uploads.filter(x => x.uid !== u.uid);
      await DB.delUpload(u.uid);
    }
    const addedOpIds = [];
    if (opList.length) {
      const now = Date.now();
      for (let i = 0; i < opList.length; i++) {
        const op = { id: uid('op'), at: now + i, synced: false, ...opList[i] };
        addedOpIds.push(op.id);
        S.ops.push(op);
        await DB.putOp(op);
      }
      scheduleOpSync();
    }
    // Move loupe to next photo if currently viewing one of the trashed items
    if (S.loupeId && ids.includes(S.loupeId)) {
      const ix = S.list.findIndex(p => p.id === S.loupeId);
      const remaining = S.list.filter(p => !ids.includes(p.id));
      S.loupeId = remaining[Math.min(ix, remaining.length - 1)]?.id || null;
      if (!S.loupeId) closeLoupe();
    }
    S.selected.clear();
    rebuildState();
    renderAll();

    toast(`Trashed ${ids.length} photo${ids.length === 1 ? '' : 's'}`, {
      label: 'Undo',
      fn: async () => {
        for (const u of localOnly) {
          S.uploads.push(u);
          await DB.putUpload(u);
        }
        for (const oid of addedOpIds) {
          const op = S.ops.find(x => x.id === oid);
          if (op && !op.synced) {
            S.ops = S.ops.filter(x => x.id !== oid);
            await DB.delOp(oid);
          }
        }
        rebuildState();
        renderAll();
      },
    });
  }

  function renderLoupe() {
    const p = S.byId.get(S.loupeId);
    if (!p) { closeLoupe(); return; }
    const lp = $('#loupe');
    lp.classList.toggle('clean', S.loupeClean);
    lp.innerHTML = '';

    const ix = S.list.findIndex(x => x.id === p.id);
    const subParts = [p.name];
    if (p.camera) subParts.push(p.camera);
    if (ix >= 0) subParts.push(`${ix + 1} / ${S.list.length}`);

    // Top bar
    const top = h('div', { class: 'lp-top' },
      h('button', { class: 'icon-btn', onclick: closeLoupe, 'aria-label': 'Back' },
        h('span', { style: { fontSize: '22px' } }, '‹')
      ),
      h('div', { class: 'lp-meta' },
        h('div', { class: 'lp-date' }, fmtDay(p.day) || p.name),
        h('div', { class: 'lp-sub' }, subParts.join(' · ')),
      ),
      // Share sends a copy (Messages, Save Image…); Trash deletes the file from the Mac too.
      h('button', { class: 'lp-tool', onclick: () => shareOrSavePhoto(p), 'aria-label': 'Share or save a copy' },
        icon('share'), h('span', null, 'Share')),
      h('button', { class: 'lp-tool danger', onclick: () => trashPhotos([p.id]), 'aria-label': 'Move to Trash' },
        icon('trash'), h('span', null, 'Trash')),
    );

    // Stage with media + swipe/zoom gestures
    let mediaEl;
    if (p.kind !== 'image') {
      mediaEl = h('video', {
        src: p._stick ? URL.createObjectURL(p._upload.blob) : `./v/${p.v}`,
        controls: true, playsinline: true,
      });
    } else {
      mediaEl = h('img', { alt: p.name });
      if (needsLocalRender(p)) {
        renderedUrl(p, 2048).then(u => { mediaEl.src = u; }).catch(() => { mediaEl.src = baseImgUrl(p, 'w'); });
      } else {
        mediaEl.src = baseImgUrl(p, 'w');
      }
    }
    const imgWrap = h('div', { class: 'lp-img-wrap' }, mediaEl);
    const stage = h('div', { class: 'lp-stage' }, imgWrap);
    attachStageGestures(stage, imgWrap, p.kind === 'image');

    // Preload adjacent photos smoothly
    for (const d of [-1, 1]) {
      const adj = S.list[ix + d];
      if (adj && adj.kind === 'image' && !needsLocalRender(adj)) {
        const pre = new Image(); pre.src = baseImgUrl(adj, 'w');
      }
    }

    // Current chips strip (albums + tags + stick status)
    const chips = h('div', { class: 'lp-chips' });
    if (p._stick) {
      chips.append(h('span', { class: 'lp-chip stick' }, p._upload.status === 'uploaded' ? 'In cloud · waiting for Mac' : 'Queued from stick'));
    }
    for (const a of p.albums) chips.append(h('span', { class: 'lp-chip album', onclick: () => openAlbumsSheet([p.id]) }, a));
    for (const t of p.tags) {
      chips.append(h('span', { class: 'lp-chip' + (S.places.has(t) ? ' place' : ''), onclick: () => openTagsSheet([p.id]) }, t));
    }

    // Rating row
    const setRate = val => {
      const next = p.rating === val ? 0 : val;
      addOps([{ op: 'rate', photoId: p.id, value: next }]);
    };
    const rateRow = h('div', { class: 'lp-rate-row' },
      h('button', { class: 'rate-btn rej' + (p.rating === -1 ? ' on' : ''), onclick: () => setRate(-1), 'aria-label': 'Reject' },
        h('span', { class: 'x' }, '✕'), 'Reject'),
      h('button', { class: 'rate-btn' + (p.rating === 1 ? ' on' : ''), onclick: () => setRate(1) }, '★'),
      h('button', { class: 'rate-btn' + (p.rating === 2 ? ' on' : ''), onclick: () => setRate(2) }, '★★'),
      h('button', { class: 'rate-btn' + (p.rating === 3 ? ' on' : ''), onclick: () => setRate(3) }, '★★★'),
      h('button', { class: 'rate-btn top' + (p.rating === 4 ? ' on' : ''), onclick: () => setRate(4) }, S.topRating),
    );

    // Edit actions row
    const acts = h('div', { class: 'lp-actions' },
      h('button', { class: 'act-btn' + (p.tags.length ? ' on' : ''), onclick: () => openTagsSheet([p.id]) },
        h('span', { style: { fontSize: '16px' } }, '#'), 'Tags'),
      h('button', { class: 'act-btn' + (p.albums.length ? ' on' : ''), onclick: () => openAlbumsSheet([p.id]) },
        h('span', { style: { fontSize: '16px' } }, '▣'), 'Albums'),
      h('button', { class: 'act-btn', disabled: !p.canRotate, onclick: () => addOps([{ op: 'rotate', photoId: p.id, dir: -1 }]) },
        h('span', { style: { fontSize: '16px' } }, '↺'), 'Left'),
      h('button', { class: 'act-btn', disabled: !p.canRotate, onclick: () => addOps([{ op: 'rotate', photoId: p.id, dir: 1 }]) },
        h('span', { style: { fontSize: '16px' } }, '↻'), 'Right'),
      h('button', { class: 'act-btn' + (p.crop ? ' on' : ''), disabled: !p.canCrop, onclick: () => openCropper(p) },
        h('span', { style: { fontSize: '16px' } }, '⬚'), 'Crop'),
    );

    const bottom = h('div', { class: 'lp-bottom' }, chips.childNodes.length ? chips : null, rateRow, acts);
    lp.append(top, stage, bottom);
  }

  function attachStageGestures(stage, wrap, zoomable) {
    let scale = 1, tx = 0, ty = 0;
    let startX = 0, startY = 0, startTx = 0, startTy = 0;
    let pinchStartDist = 0, pinchStartScale = 1;
    let swiping = false, moved = false, lastTap = 0;

    const apply = (anim = false) => {
      wrap.style.transition = anim ? 'transform .18s ease-out' : 'none';
      wrap.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
    };
    const dist = ts => Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);

    stage.addEventListener('touchstart', e => {
      moved = false;
      if (e.touches.length === 2 && zoomable) {
        pinchStartDist = dist(e.touches);
        pinchStartScale = scale;
        swiping = false;
      } else if (e.touches.length === 1) {
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        startTx = tx; startTy = ty;
        swiping = scale <= 1.02;
      }
    }, { passive: true });

    stage.addEventListener('touchmove', e => {
      if (e.touches.length === 2 && zoomable && pinchStartDist > 0) {
        e.preventDefault();
        moved = true;
        scale = Math.max(1, Math.min(5, pinchStartScale * (dist(e.touches) / pinchStartDist)));
        if (scale <= 1.02) { tx = 0; ty = 0; }
        apply(false);
      } else if (e.touches.length === 1) {
        const dx = e.touches[0].clientX - startX;
        const dy = e.touches[0].clientY - startY;
        if (Math.hypot(dx, dy) > 8) moved = true;
        if (scale > 1.02) {
          e.preventDefault();
          tx = startTx + dx; ty = startTy + dy;
          apply(false);
        } else if (swiping && Math.abs(dx) > Math.abs(dy)) {
          e.preventDefault();
          tx = dx; ty = 0;
          apply(false);
        }
      }
    }, { passive: false });

    stage.addEventListener('touchend', e => {
      if (e.touches.length > 0) return;
      if (swiping && scale <= 1.02) {
        if (tx < -65) { stepLoupe(1); return; }
        if (tx > 65) { stepLoupe(-1); return; }
        tx = 0; ty = 0; apply(true);
      }
      if (!moved) {
        const now = Date.now();
        if (zoomable && now - lastTap < 280) {
          lastTap = 0;
          scale = scale > 1.2 ? 1 : 2.5;
          tx = 0; ty = 0;
          apply(true);
        } else {
          lastTap = now;
          setTimeout(() => {
            if (lastTap === now) {
              S.loupeClean = !S.loupeClean;
              $('#loupe').classList.toggle('clean', S.loupeClean);
            }
          }, 290);
        }
      }
    });
  }

  // ------------------------------------------------------------------ Touch Cropper (matches desktop disp coords)
  async function openCropper(p) {
    const el = $('#cropper');
    el.hidden = false;
    el.innerHTML = '';

    let rect = p.crop ? [...p.crop] : [0.05, 0.05, 0.95, 0.95];
    let ratio = null; // null = free, else width/height in normalized canvas pixels

    const src = baseImgUrl(p, 'u');
    const im = await loadImage(src);
    const rot = p._deltaRot;
    const rw = (rot === 90 || rot === 270) ? im.naturalHeight : im.naturalWidth;
    const rh = (rot === 90 || rot === 270) ? im.naturalWidth : im.naturalHeight;

    const canvas = document.createElement('canvas');
    const stage = h('div', { class: 'cr-stage' });
    const wrap = h('div', { class: 'cr-canvas-wrap' }, canvas);
    const box = h('div', { class: 'cr-box' },
      h('div', { class: 'cr-grid-h1' }), h('div', { class: 'cr-grid-h2' }),
      h('div', { class: 'cr-grid-v1' }), h('div', { class: 'cr-grid-v2' }),
    );
    const handles = ['nw','ne','sw','se','n','s','e','w'].map(pos => {
      const hd = h('div', { class: 'cr-handle', 'data-pos': pos });
      box.append(hd);
      return hd;
    });
    wrap.append(box);
    stage.append(wrap);

    const ratios = [
      { lbl: 'Free', v: null },
      { lbl: 'Original', v: rw / rh },
      { lbl: '4:3', v: 4 / 3 },
      { lbl: '3:2', v: 3 / 2 },
      { lbl: '1:1', v: 1 },
      { lbl: '4:5', v: 4 / 5 },
      { lbl: '16:9', v: 16 / 9 },
      { lbl: '9:16', v: 9 / 16 },
    ];
    const ratioBar = h('div', { class: 'cr-ratios' });

    const close = () => { el.hidden = true; el.innerHTML = ''; };
    el.append(
      h('div', { class: 'cr-top' },
        h('button', { class: 'btn small', onclick: close }, 'Cancel'),
        h('h2', null, 'Crop'),
        h('button', { class: 'btn primary small', onclick: () => {
          const isFull = rect[0] <= 0.005 && rect[1] <= 0.005 && rect[2] >= 0.995 && rect[3] >= 0.995;
          addOps([{ op: 'crop', photoId: p.id, crop: isFull ? null : rect.map(n => +n.toFixed(5)) }]);
          close();
        } }, 'Apply'),
      ),
      stage,
      ratioBar,
      h('div', { class: 'cr-foot' },
        h('button', { class: 'btn small', onclick: () => {
          addOps([{ op: 'crop', photoId: p.id, crop: null }]);
          close();
        } }, 'Reset crop'),
        h('span', { style: { color: 'var(--muted)', fontSize: '12px', alignSelf: 'center' } }, 'Drag corners or inside'),
      ),
    );

    // Draw rotated uncropped image fitted into stage
    const sr = stage.getBoundingClientRect();
    const maxW = Math.max(200, sr.width - 40);
    const maxH = Math.max(200, sr.height - 40);
    const sc = Math.min(maxW / rw, maxH / rh);
    const cw = Math.round(rw * sc), ch = Math.round(rh * sc);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    canvas.style.width = cw + 'px';
    canvas.style.height = ch + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.translate(cw / 2, ch / 2);
    ctx.rotate((rot * Math.PI) / 180);
    const dw = (rot === 90 || rot === 270) ? ch : cw;
    const dh = (rot === 90 || rot === 270) ? cw : ch;
    ctx.drawImage(im, -dw / 2, -dh / 2, dw, dh);

    const posMap = {
      nw: [0, 0], ne: [100, 0], sw: [0, 100], se: [100, 100],
      n: [50, 0], s: [50, 100], e: [100, 50], w: [0, 50],
    };
    for (const hd of handles) {
      const [px, py] = posMap[hd.dataset.pos];
      hd.style.left = px + '%';
      hd.style.top = py + '%';
    }

    const syncBox = () => {
      box.style.left = (rect[0] * cw) + 'px';
      box.style.top = (rect[1] * ch) + 'px';
      box.style.width = ((rect[2] - rect[0]) * cw) + 'px';
      box.style.height = ((rect[3] - rect[1]) * ch) + 'px';
    };
    syncBox();

    const applyRatio = r => {
      ratio = r;
      ratioBar.querySelectorAll('button').forEach((b, i) => b.classList.toggle('on', ratios[i].v === r));
      if (!r) return;
      const cx = (rect[0] + rect[2]) / 2, cy = (rect[1] + rect[3]) / 2;
      let bw = (rect[2] - rect[0]) * cw, bh = (rect[3] - rect[1]) * ch;
      if (bw / bh > r) bw = bh * r; else bh = bw / r;
      if (bw > cw) { bw = cw; bh = bw / r; }
      if (bh > ch) { bh = ch; bw = bh * r; }
      const nw = bw / cw, nh = bh / ch;
      let x0 = Math.max(0, Math.min(1 - nw, cx - nw / 2));
      let y0 = Math.max(0, Math.min(1 - nh, cy - nh / 2));
      rect = [x0, y0, x0 + nw, y0 + nh];
      syncBox();
    };
    for (const r of ratios) {
      ratioBar.append(h('button', {
        class: 'chip-btn' + (r.v === null ? ' on' : ''),
        onclick: () => applyRatio(r.v),
      }, r.lbl));
    }

    let drag = null;
    const onDown = (mode, e) => {
      e.preventDefault();
      e.stopPropagation();
      const pt = e.touches ? e.touches[0] : e;
      drag = { mode, x: pt.clientX, y: pt.clientY, start: [...rect] };
    };
    box.addEventListener('pointerdown', e => {
      const hd = e.target.closest('.cr-handle');
      onDown(hd ? hd.dataset.pos : 'move', e);
      box.setPointerCapture(e.pointerId);
    });
    box.addEventListener('pointermove', e => {
      if (!drag) return;
      e.preventDefault();
      const dx = (e.clientX - drag.x) / cw;
      const dy = (e.clientY - drag.y) / ch;
      let [x0, y0, x1, y1] = drag.start;
      const min = 0.08;
      if (drag.mode === 'move') {
        const w = x1 - x0, hh = y1 - y0;
        x0 = Math.max(0, Math.min(1 - w, x0 + dx));
        y0 = Math.max(0, Math.min(1 - hh, y0 + dy));
        rect = [x0, y0, x0 + w, y0 + hh];
      } else {
        if (drag.mode.includes('w')) x0 = Math.max(0, Math.min(x1 - min, x0 + dx));
        if (drag.mode.includes('e')) x1 = Math.min(1, Math.max(x0 + min, x1 + dx));
        if (drag.mode.includes('n')) y0 = Math.max(0, Math.min(y1 - min, y0 + dy));
        if (drag.mode.includes('s')) y1 = Math.min(1, Math.max(y0 + min, y1 + dy));
        if (ratio) {
          const bw = (x1 - x0) * cw;
          let nh = (bw / ratio) / ch;
          if (drag.mode.includes('n')) {
            y0 = Math.max(0, y1 - nh);
            nh = y1 - y0;
          } else {
            y1 = Math.min(1, y0 + nh);
            nh = y1 - y0;
          }
          const nw = (nh * ch * ratio) / cw;
          if (drag.mode.includes('w')) x0 = Math.max(0, x1 - nw);
          else x1 = Math.min(1, x0 + nw);
        }
        rect = [x0, y0, x1, y1];
      }
      syncBox();
    });
    box.addEventListener('pointerup', () => { drag = null; });
    box.addEventListener('pointercancel', () => { drag = null; });
  }

  // ------------------------------------------------------------------ Bottom Sheets (Tags, Albums, Batch Rate, Sync)
  function openSheet(title, renderBody) {
    const sh = $('#sheet');
    sh.innerHTML = '';
    const body = h('div', { class: 'sh-body' });
    sh.append(
      h('div', { class: 'sh-handle' }),
      h('div', { class: 'sh-head' },
        h('h2', null, title),
        h('button', { class: 'btn small', onclick: closeSheet }, 'Done'),
      ),
      body,
    );
    renderBody(body);
    $('#sheetBackdrop').hidden = false;
    sh.hidden = false;
  }
  function closeSheet() {
    $('#sheetBackdrop').hidden = true;
    $('#sheet').hidden = true;
  }

  function openTagsSheet(ids) {
    let q = '';
    openSheet(ids.length > 1 ? `Tags (${ids.length} photos)` : 'Tags', body => {
      const render = () => {
        const photos = ids.map(id => S.byId.get(id)).filter(Boolean);
        const hasTag = t => photos.length > 0 && photos.every(p => p.tags.includes(t));
        const someTag = t => photos.some(p => p.tags.includes(t));

        const toggleTag = t => {
          const on = hasTag(t);
          addOps(photos.map(p => ({ op: on ? 'removeTag' : 'addTag', photoId: p.id, tag: t })));
          render();
        };
        const setPlace = pl => {
          const on = hasTag(pl);
          addOps(photos.map(p => ({ op: 'setPlace', photoId: p.id, place: on ? '' : pl })));
          render();
        };

        const listEl = body.querySelector('.sh-tag-list') || h('div', { class: 'sh-tag-list' });
        listEl.innerHTML = '';

        const filt = t => !q || t.toLowerCase().includes(q.toLowerCase());

        // Places first (single-select)
        const placeList = [...S.places].filter(filt).sort();
        if (placeList.length) {
          listEl.append(h('div', { class: 'sh-sec' }, 'Place'));
          const row = h('div', { class: 'sh-chips' });
          for (const pl of placeList) {
            row.append(h('button', {
              class: 'sh-chip place' + (someTag(pl) ? ' on' : ''),
              onclick: () => setPlace(pl),
            }, pl));
          }
          listEl.append(row);
        }

        const shown = new Set(S.places);
        for (const cat of S.tagCategories) {
          if (cat.name === 'Places') continue;
          const tags = (cat.tags || []).filter(t => !shown.has(t) && filt(t));
          if (!tags.length) continue;
          listEl.append(h('div', { class: 'sh-sec' }, cat.name));
          const row = h('div', { class: 'sh-chips' });
          for (const t of tags) {
            shown.add(t);
            row.append(h('button', {
              class: 'sh-chip' + (someTag(t) ? ' on' : ''),
              onclick: () => toggleTag(t),
            }, t));
          }
          listEl.append(row);
        }

        const extra = [...new Set([...S.knownTags, ...photos.flatMap(p => p.tags)])]
          .filter(t => !shown.has(t) && filt(t)).sort();
        if (extra.length) {
          listEl.append(h('div', { class: 'sh-sec' }, 'Other'));
          const row = h('div', { class: 'sh-chips' });
          for (const t of extra) {
            row.append(h('button', {
              class: 'sh-chip' + (someTag(t) ? ' on' : ''),
              onclick: () => toggleTag(t),
            }, t));
          }
          listEl.append(row);
        }

        if (!listEl.parentNode) body.append(listEl);
      };

      const inp = h('input', {
        class: 'sh-input', placeholder: 'Filter or add new tag…',
        oninput: e => { q = e.target.value.trim(); render(); },
      });
      const addNew = () => {
        const t = inp.value.trim().toLowerCase();
        if (!t) return;
        const ops = [];
        if (!S.knownTags.includes(t)) ops.push({ op: 'createTag', name: t });
        for (const id of ids) ops.push({ op: 'addTag', photoId: id, tag: t });
        addOps(ops);
        inp.value = ''; q = '';
        render();
      };
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') addNew(); });
      body.append(
        h('div', { class: 'sh-input-row' }, inp, h('button', { class: 'btn primary small', onclick: addNew }, 'Add')),
      );
      render();
    });
  }

  function openAlbumsSheet(ids) {
    openSheet(ids.length > 1 ? `Albums (${ids.length} photos)` : 'Albums', body => {
      const render = () => {
        const photos = ids.map(id => S.byId.get(id)).filter(Boolean);
        const listEl = body.querySelector('.sh-alb-list') || h('div', { class: 'sh-alb-list' });
        listEl.innerHTML = '';

        const addRow = (a, depth = 0) => {
          const allIn = photos.length > 0 && photos.every(p => p.albums.includes(a));
          const someIn = photos.some(p => p.albums.includes(a));
          listEl.append(h('button', {
            class: 'sh-row',
            style: { width: '100%', paddingLeft: (4 + depth * 18) + 'px' },
            onclick: () => {
              addOps(photos.map(p => ({ op: allIn ? 'removeAlbum' : 'addAlbum', photoId: p.id, album: a })));
              render();
            },
          },
            h('span', { style: { fontWeight: someIn ? '650' : '400', color: someIn ? 'var(--accent)' : 'var(--text)' } }, a),
            h('span', { style: { color: someIn ? 'var(--accent)' : 'var(--muted)' } }, allIn ? '✓' : someIn ? '–' : '+'),
          ));
          for (const ch of S.albums.filter(x => S.albumParent[x] === a)) addRow(ch, depth + 1);
        };
        for (const a of S.albums.filter(x => !S.albumParent[x])) addRow(a, 0);
        if (!listEl.parentNode) body.append(listEl);
      };

      const inp = h('input', { class: 'sh-input', placeholder: 'New album name…' });
      const create = () => {
        const name = inp.value.trim();
        if (!name) return;
        const ops = [{ op: 'createAlbum', name }];
        for (const id of ids) ops.push({ op: 'addAlbum', photoId: id, album: name });
        addOps(ops);
        inp.value = '';
        render();
      };
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') create(); });
      body.append(
        h('div', { class: 'sh-input-row' }, inp, h('button', { class: 'btn primary small', onclick: create }, 'Create')),
      );
      render();
    });
  }

  function openBatchRateSheet(ids) {
    openSheet(`Rate ${ids.length} photos`, body => {
      const apply = v => {
        addOps(ids.map(id => ({ op: 'rate', photoId: id, value: v })));
        closeSheet();
        toast('Updated rating');
      };
      const row = h('div', { class: 'lp-rate-row', style: { marginBottom: '10px' } },
        h('button', { class: 'rate-btn rej', onclick: () => apply(-1), 'aria-label': 'Reject' }, h('span', { class: 'x' }, '✕'), 'Reject'),
        h('button', { class: 'rate-btn', onclick: () => apply(0) }, 'Clear'),
        h('button', { class: 'rate-btn', onclick: () => apply(1) }, '★'),
        h('button', { class: 'rate-btn', onclick: () => apply(2) }, '★★'),
        h('button', { class: 'rate-btn', onclick: () => apply(3) }, '★★★'),
        h('button', { class: 'rate-btn top', onclick: () => apply(4) }, S.topRating),
      );
      body.append(row);
    });
  }

  // ------------------------------------------------------------------ Offline Thumbnail Pre-cacher
  async function startPrecache(onUpdate) {
    if (S.precache && S.precache.running) {
      S.precache.abort = true;
      return;
    }
    const urls = (S.lib?.photos || []).map(p => `./t/${p.tk}.jpg`);
    if (!urls.length) return;
    const cache = await caches.open(MEDIA_CACHE);
    S.precache = { running: true, done: 0, total: urls.length, abort: false };
    onUpdate();

    const CONC = 6;
    let i = 0;
    const worker = async () => {
      while (i < urls.length && !S.precache.abort) {
        const u = urls[i++];
        try {
          const hit = await cache.match(u);
          if (!hit) {
            const res = await fetch(u);
            if (res.ok) await cache.put(u, res);
          }
        } catch {}
        S.precache.done++;
        if (S.precache.done % 15 === 0 || S.precache.done === urls.length) onUpdate();
      }
    };
    await Promise.all(Array.from({ length: CONC }, worker));
    const aborted = S.precache.abort;
    S.precache.running = false;
    onUpdate();
    toast(aborted ? 'Paused offline download' : 'All thumbnails saved for offline browsing');
  }

  function openSyncSheet() {
    openSheet('Sync & Offline', body => {
      const render = () => {
        body.innerHTML = '';
        const unsynced = S.ops.filter(o => !o.synced).length;
        const waitingMac = S.serverOps.length;
        const queuedUp = S.uploads.filter(u => u.status === 'queued');
        const cloudUp = S.uploads.filter(u => u.status === 'uploaded');
        const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

        // Card 1: Mac sync
        body.append(h('div', { class: 'sh-card' },
          h('h3', null, S.online ? 'Connected' : 'Offline mode'),
          h('p', null,
            `Last Mac sync: ${S.lib?.syncedAt || 'Not synced yet'}` +
            (unsynced ? ` · ${unsynced} edit${unsynced === 1 ? '' : 's'} on phone` : '') +
            (waitingMac ? ` · ${waitingMac} waiting for Mac` : '')
          ),
          h('button', {
            class: 'btn primary small',
            disabled: !S.online,
            onclick: async () => { await refreshFromServer(true); render(); },
          }, 'Sync now'),
        ));

        // Card 2: Stick photo queue
        const qBytes = queuedUp.reduce((s, u) => s + (u.size || 0), 0);
        body.append(h('div', { class: 'sh-card' },
          h('h3', null, 'Camera stick queue'),
          h('p', null,
            queuedUp.length
              ? `${queuedUp.length} photo${queuedUp.length === 1 ? '' : 's'} (${fmtBytes(qBytes)}) saved on your phone waiting for Wi-Fi.`
              : cloudUp.length
                ? `${cloudUp.length} photo${cloudUp.length === 1 ? '' : 's'} uploaded and waiting for your Mac to pull them down.`
                : 'Plug in your stick, tap + to pick photos, and edit them even offline.'
          ),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' } },
            h('button', { class: 'btn small', onclick: () => { closeSheet(); $('#stickInput').click(); } }, '+ Import from stick'),
            queuedUp.length ? h('button', {
              class: 'btn primary small',
              disabled: !S.online || S.uploading,
              onclick: async () => { closeSheet(); await uploadQueuedStickPhotos(); },
            }, `Upload ${queuedUp.length} now`) : null,
          ),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--muted)' } },
            h('input', {
              type: 'checkbox',
              checked: !!S.settings.autoUpload,
              onchange: async e => {
                S.settings.autoUpload = e.target.checked;
                await DB.setKV('settings', S.settings);
                if (S.settings.autoUpload && S.online && queuedUp.length) uploadQueuedStickPhotos();
              },
            }),
            'Auto-upload stick photos whenever online (uses cellular if not on Wi-Fi)'
          ),
        ));

        // Card 3: Offline thumbnails
        const pc = S.precache;
        const pct = pc && pc.total ? Math.round((pc.done / pc.total) * 100) : 0;
        body.append(h('div', { class: 'sh-card' },
          h('h3', null, 'Offline browsing'),
          h('p', null, `Save thumbnails of all ${(S.lib?.photos || []).length.toLocaleString()} photos on your phone (~60 MB) so you can browse and edit without signal.`),
          pc ? h('div', null,
            h('div', { class: 'sh-prog' }, h('div', { style: { width: pct + '%' } })),
            h('p', { style: { marginBottom: '8px' } }, `${pc.done.toLocaleString()} / ${pc.total.toLocaleString()} thumbnails saved`),
          ) : null,
          h('button', {
            class: 'btn small',
            disabled: !S.online && !(pc && pc.running),
            onclick: () => startPrecache(render),
          }, pc && pc.running ? 'Pause download' : 'Download all thumbnails'),
        ));

        if (!isStandalone) {
          body.append(h('div', { class: 'sh-card' },
            h('h3', null, 'Add to iPhone Home Screen'),
            h('p', { style: { marginBottom: 0 } }, 'In Safari, tap the Share button at the bottom, then tap “Add to Home Screen” for a full-screen app icon.'),
          ));
        }
      };
      render();
    });
  }

  // ------------------------------------------------------------------ Wiring events & boot
  function wire() {
    $('#menuBtn').onclick = openDrawer;
    $('#drawerBackdrop').onclick = closeDrawer;
    $('#sheetBackdrop').onclick = closeSheet;
    $('#syncPill').onclick = () => (S.signedOut && S.online ? signIn() : openSyncSheet());
    $('#importBtn').onclick = () => $('#stickInput').click();
    $('#stickInput').onchange = e => {
      if (e.target.files && e.target.files.length) importFromStick(e.target.files);
      e.target.value = '';
    };

    $('#searchInput').oninput = e => {
      S.search = e.target.value;
      $('#clearSearch').hidden = !S.search;
      S.shown = PAGE_SIZE;
      renderGrid();
    };
    $('#clearSearch').onclick = () => {
      S.search = ''; $('#searchInput').value = ''; $('#clearSearch').hidden = true;
      renderGrid();
    };
    $('#sortBtn').onclick = () => {
      S.sort = S.sort === 'newest' ? 'oldest' : 'newest';
      S.shown = PAGE_SIZE;
      renderAll();
    };
    $('#selectBtn').onclick = () => {
      S.selectMode = !S.selectMode;
      S.selected.clear();
      renderAll();
    };
    $('#loadMoreBtn').onclick = () => { S.shown += PAGE_SIZE; renderGrid(); };

    $('#selRate').onclick = () => openBatchRateSheet([...S.selected]);
    $('#selTag').onclick = () => openTagsSheet([...S.selected]);
    $('#selAlbum').onclick = () => openAlbumsSheet([...S.selected]);
    $('#selTrash').onclick = () => trashPhotos([...S.selected]);

    window.addEventListener('online', () => {
      S.online = true;
      renderSyncPill();
      renderQueueBanner();
      refreshFromServer(false);
      if (S.settings.autoUpload) uploadQueuedStickPhotos();
    });
    window.addEventListener('offline', () => {
      S.online = false;
      renderSyncPill();
      renderQueueBanner();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && navigator.onLine) refreshFromServer(false);
    });
  }

  async function boot() {
    if (location.search.includes('signin')) history.replaceState(null, '', location.pathname);   // back from signing in
    wire();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
    // Load local offline state immediately (instant launch even in airplane mode!)
    const [lib, ops, serverOps, uploads, settings] = await Promise.all([
      DB.getKV('library'),
      DB.allOps(),
      DB.getKV('serverOps'),
      DB.allUploads(),
      DB.getKV('settings'),
    ]);
    if (lib) S.lib = lib;
    if (Array.isArray(ops)) S.ops = ops;
    if (Array.isArray(serverOps)) S.serverOps = serverOps;
    if (Array.isArray(uploads)) S.uploads = uploads;
    if (settings) S.settings = { autoUpload: false, ...settings };

    rebuildState();
    renderAll();

    // Then silently sync with Cloudflare if online
    if (navigator.onLine) refreshFromServer(false);
  }

  boot();
})();
