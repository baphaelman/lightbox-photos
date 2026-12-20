// Lightbox shared galleries. Pages, pictures and lists are static files served before this code runs.
// This only handles what static files can't: zip downloads, and a friendly page for links that are gone.

const enc = new TextEncoder();

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/g\/([\w-]{10,})\/zip$/);
    if (m && (req.method === 'GET' || req.method === 'HEAD')) return zip(req, env, ctx, m[1], url);
    const pk = url.pathname.match(/^\/g\/([\w-]{10,})\/picks$/);
    if (pk && req.method === 'POST') return savePicks(req, env, pk[1], url);
    return gone();
  },
};

function gone() {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Not available</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;text-align:center;
font:17px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#111;color:#aaa;padding:24px}
h1{font-size:20px;color:#eee;font-weight:600;margin:0 0 6px}</style></head>
<body><div><h1>These photos aren't here any more</h1><p>Ask whoever sent you the link for a new one.</p></div></body></html>`,
  { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'x-robots-tag': 'noindex' } });
}

// A friend's circled photos, under their name, so Lightbox can show who picked what.
async function savePicks(req, env, id, url) {
  if (!env.PICKS) return new Response('Not set up', { status: 503 });
  const res = await env.ASSETS.fetch(new Request(new URL(`/g/${id}/manifest.json`, url)));
  if (!res.ok) return gone();
  const man = await res.json();
  let b;
  try { b = await req.json(); } catch { return new Response('Bad request', { status: 400 }); }
  const v = String(b.v || '');
  if (!/^[\w-]{8,40}$/.test(v)) return new Response('Bad request', { status: 400 });
  const known = new Set(man.photos.map(p => p.k));
  const keys = [...new Set((Array.isArray(b.keys) ? b.keys : []).map(String))].filter(k => known.has(k)).slice(0, 5000);
  const name = String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!keys.length) await env.PICKS.delete(`${id}/${v}`);
  else await env.PICKS.put(`${id}/${v}`, JSON.stringify({ name, keys, at: new Date().toISOString() }));
  return new Response(null, { status: 204 });
}

// A zip of full-size files, stored (photos don't compress), built on the fly from the gallery's list,
// which carries each file's size and checksum so the download has a known length from the start.
async function zip(req, env, ctx, id, url) {
  const res = await env.ASSETS.fetch(new Request(new URL(`/g/${id}/manifest.json`, url)));
  if (!res.ok) return gone();
  const man = await res.json();
  const person = url.searchParams.has('p') ? +url.searchParams.get('p') : null;
  const only = url.searchParams.has('k') ? new Set(url.searchParams.get('k').split(',')) : null;
  let photos = man.photos.filter(p => (person == null || p.p.includes(person)) && (!only || only.has(p.k)));
  const per = man.zipPart || 40;
  const parts = Math.max(1, Math.ceil(photos.length / per));
  const part = Math.min(Math.max(1, +url.searchParams.get('part') || 1), parts);
  photos = photos.slice((part - 1) * per, part * per);
  if (!photos.length) return new Response('Nothing to download', { status: 404 });

  let base = man.zipName || 'Photos';
  if (only) base += ' - picks';
  else if (person != null && man.people[person]) base += ' - ' + man.people[person].name;
  const fname = base + (parts > 1 ? ` (${part} of ${parts})` : '') + '.zip';
  const folder = base.replace(/[\\/]/g, '-');

  const entries = photos.map(p => ({ p, name: enc.encode(`${folder}/${p.n}`), ...dos(p.day, p.t) }));
  let size = 22;
  for (const e of entries) size += 30 + e.name.length + e.p.s + 46 + e.name.length;
  if (size > 0xffffffff) return new Response('Too big for one download', { status: 413 });

  const headers = {
    'content-type': 'application/zip',
    'content-length': String(size),
    'content-disposition': `attachment; filename="${fname.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(fname)}`,
    'cache-control': 'no-store',
  };
  if (req.method === 'HEAD') return new Response(null, { headers });

  const { readable, writable } = new FixedLengthStream(size);
  ctx.waitUntil((async () => {
    let offset = 0;
    const write = async bytes => {
      const w = writable.getWriter();
      await w.write(bytes);
      w.releaseLock();
      offset += bytes.length;
    };
    try {
      for (const e of entries) {
        e.offset = offset;
        await write(local(e));
        const r = await env.ASSETS.fetch(new Request(new URL(`/g/${id}/o/${e.p.o}`, url)));
        if (!r.ok || !r.body) throw new Error('missing ' + e.p.o);
        await r.body.pipeTo(writable, { preventClose: true });
        offset += e.p.s;
      }
      const start = offset;
      for (const e of entries) await write(central(e));
      await write(end(entries.length, offset - start, start));
      await writable.close();
    } catch (err) {
      await writable.abort(err);
    }
  })());
  return new Response(readable, { headers });
}

function dos(day, time) {
  const [y, mo, d] = (day || '1980-01-01').split('-').map(Number);
  const [hh, mm] = (time || '12:00').split(':').map(Number);
  return {
    date: ((Math.max(y, 1980) - 1980) << 9) | ((mo || 1) << 5) | (d || 1),
    time: ((hh || 0) << 11) | ((mm || 0) << 5),
  };
}

function local(e) {
  const b = new Uint8Array(30 + e.name.length), v = new DataView(b.buffer);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, 20, true);           // version needed
  v.setUint16(6, 0x0800, true);       // names are UTF-8
  v.setUint16(8, 0, true);            // stored
  v.setUint16(10, e.time, true);
  v.setUint16(12, e.date, true);
  v.setUint32(14, e.p.crc >>> 0, true);
  v.setUint32(18, e.p.s, true);
  v.setUint32(22, e.p.s, true);
  v.setUint16(26, e.name.length, true);
  v.setUint16(28, 0, true);
  b.set(e.name, 30);
  return b;
}

function central(e) {
  const b = new Uint8Array(46 + e.name.length), v = new DataView(b.buffer);
  v.setUint32(0, 0x02014b50, true);
  v.setUint16(4, 20, true);
  v.setUint16(6, 20, true);
  v.setUint16(8, 0x0800, true);
  v.setUint16(10, 0, true);
  v.setUint16(12, e.time, true);
  v.setUint16(14, e.date, true);
  v.setUint32(16, e.p.crc >>> 0, true);
  v.setUint32(20, e.p.s, true);
  v.setUint32(24, e.p.s, true);
  v.setUint16(28, e.name.length, true);
  v.setUint32(42, e.offset, true);
  b.set(e.name, 46);
  return b;
}

function end(n, size, start) {
  const b = new Uint8Array(22), v = new DataView(b.buffer);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, n, true);
  v.setUint16(10, n, true);
  v.setUint32(12, size, true);
  v.setUint32(16, start, true);
  return b;
}
