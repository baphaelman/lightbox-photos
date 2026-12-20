// Lightbox Phone: private personal library + offline sync queue on Cloudflare Workers + KV.
// Static assets (app shell, library.json, thumbnails, previews) live under /p/<TOKEN>/
// and are served by ASSETS before this worker runs. This worker handles:
// - syncing queued offline edits (ops) to KV
// - uploading queued camera-stick photos to KV (with a safety size cap under the 1 GB free limit)
// - listing pending ops & uploads so the phone stays consistent across refreshes / tabs

const MAX_UPLOAD_FILE = 24 * 1024 * 1024;    // KV max value size is 25 MiB
const MAX_INBOX_BYTES = 750 * 1024 * 1024;   // stay comfortably under Cloudflare KV's 1 GB free cap

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const token = env.TOKEN || '';
    if (!token) return gone();
    const prefix = `/p/${token}`;
    if (!url.pathname.startsWith(prefix + '/')) return gone();
    const sub = url.pathname.slice(prefix.length);

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    }
    if (sub === '/api/status' && req.method === 'GET') return status(env);
    if (sub === '/api/pending' && req.method === 'GET') return pending(env);
    if (sub === '/api/ops' && req.method === 'POST') return pushOps(req, env);
    if (sub === '/api/uploads' && req.method === 'GET') return listUploads(env);
    if (sub === '/api/upload' && req.method === 'POST') return putUpload(req, env);
    if (sub.startsWith('/api/upload/') && req.method === 'DELETE') {
      return deleteUpload(env, decodeURIComponent(sub.slice('/api/upload/'.length)));
    }
    return gone();
  },
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}

function gone() {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Lightbox</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;text-align:center;
font:17px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#121214;color:#8e8e93;padding:24px}
h1{font-size:20px;color:#ececef;font-weight:600;margin:0 0 6px}</style></head>
<body><div><h1>Lightbox</h1><p>Open this from your private Lightbox phone link.</p></div></body></html>`,
  { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'x-robots-tag': 'noindex, nofollow' } });
}

async function listAll(kv, prefix) {
  const keys = [];
  let cursor;
  for (let i = 0; i < 20; i++) {
    const r = await kv.list({ prefix, cursor, limit: 1000 });
    keys.push(...(r.keys || []));
    if (r.list_complete || !r.cursor) break;
    cursor = r.cursor;
  }
  return keys;
}

async function status(env) {
  if (!env.SYNC) return json({ error: 'Sync storage not configured' }, 503);
  const [opKeys, upKeys] = await Promise.all([
    listAll(env.SYNC, 'ops/'),
    listAll(env.SYNC, 'upload/'),
  ]);
  let usedBytes = 0;
  const uploads = [];
  for (const k of upKeys) {
    const uid = k.name.slice('upload/'.length);
    const meta = k.metadata || {};
    usedBytes += Number(meta.size || 0);
    uploads.push({ uid, name: meta.name || '', size: Number(meta.size || 0), date: meta.date || '', at: meta.at || '' });
  }
  return json({
    ok: true,
    opBatches: opKeys.length,
    uploads,
    usedBytes,
    limitBytes: MAX_INBOX_BYTES,
  });
}

async function pending(env) {
  if (!env.SYNC) return json({ ops: [], uploads: [] });
  const [opKeys, upKeys] = await Promise.all([
    listAll(env.SYNC, 'ops/'),
    listAll(env.SYNC, 'upload/'),
  ]);
  const batches = await Promise.all(opKeys.map(k => env.SYNC.get(k.name, 'json')));
  const ops = [];
  const seen = new Set();
  for (const b of batches) {
    if (!b || !Array.isArray(b.ops)) continue;
    for (const op of b.ops) {
      if (op && op.id && !seen.has(op.id)) {
        seen.add(op.id);
        ops.push(op);
      }
    }
  }
  ops.sort((a, b) => (a.at || 0) - (b.at || 0));
  const uploads = upKeys.map(k => ({
    uid: k.name.slice('upload/'.length),
    ...(k.metadata || {}),
  }));
  return json({ ops, uploads });
}

async function pushOps(req, env) {
  if (!env.SYNC) return json({ error: 'Sync storage not configured' }, 503);
  let body;
  try { body = await req.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
  const ops = Array.isArray(body.ops) ? body.ops : [];
  if (!ops.length) return json({ ok: true, saved: 0 });
  if (ops.length > 2000) return json({ error: 'Too many ops in one batch' }, 400);
  const batchId = String(body.batchId || crypto.randomUUID()).replace(/[^\w-]/g, '').slice(0, 48);
  const ts = String(Date.now()).padStart(14, '0');
  await env.SYNC.put(`ops/${ts}-${batchId}`, JSON.stringify({
    batchId,
    at: new Date().toISOString(),
    ops,
  }));
  return json({ ok: true, saved: ops.length });
}

async function listUploads(env) {
  if (!env.SYNC) return json({ uploads: [], usedBytes: 0, limitBytes: MAX_INBOX_BYTES });
  const upKeys = await listAll(env.SYNC, 'upload/');
  let usedBytes = 0;
  const uploads = upKeys.map(k => {
    const meta = k.metadata || {};
    usedBytes += Number(meta.size || 0);
    return { uid: k.name.slice('upload/'.length), ...meta };
  });
  return json({ uploads, usedBytes, limitBytes: MAX_INBOX_BYTES });
}

function decodeMetaHeader(raw) {
  if (!raw) return null;
  const bin = atob(raw);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function putUpload(req, env) {
  if (!env.SYNC) return json({ error: 'Sync storage not configured' }, 503);
  let meta;
  try { meta = decodeMetaHeader(req.headers.get('x-photo-meta')); } catch { return json({ error: 'Bad photo metadata' }, 400); }
  const uid = String((meta && meta.uid) || '').replace(/[^\w-]/g, '').slice(0, 64);
  const name = String((meta && meta.name) || 'IMG.JPG').replace(/[\\/]/g, '_').slice(0, 180);
  if (!uid) return json({ error: 'Missing uid' }, 400);

  const buf = await req.arrayBuffer();
  if (!buf.byteLength) return json({ error: 'Empty file' }, 400);
  if (buf.byteLength > MAX_UPLOAD_FILE) {
    return json({ error: 'File is larger than 24 MB (import this one on your Mac)' }, 413);
  }

  // Check current inbox usage so we never hit Cloudflare KV's 1 GB free cap
  const upKeys = await listAll(env.SYNC, 'upload/');
  let usedBytes = 0;
  for (const k of upKeys) {
    if (k.name === `upload/${uid}`) continue;
    usedBytes += Number((k.metadata && k.metadata.size) || 0);
  }
  if (usedBytes + buf.byteLength > MAX_INBOX_BYTES) {
    return json({
      error: 'Inbox is full — open Lightbox on your Mac to pull down waiting photos first',
      full: true,
      usedBytes,
      limitBytes: MAX_INBOX_BYTES,
    }, 507);
  }

  const kvMeta = {
    uid,
    name,
    size: buf.byteLength,
    date: String(meta.date || '').slice(0, 32),
    lastModified: Number(meta.lastModified || 0),
    contentType: String(meta.contentType || 'image/jpeg').slice(0, 64),
    at: new Date().toISOString(),
  };
  await env.SYNC.put(`upload/${uid}`, buf, { metadata: kvMeta });
  return json({
    ok: true,
    uid,
    usedBytes: usedBytes + buf.byteLength,
    limitBytes: MAX_INBOX_BYTES,
  });
}

async function deleteUpload(env, uid) {
  if (!env.SYNC) return json({ ok: true });
  const clean = String(uid || '').replace(/[^\w-]/g, '').slice(0, 64);
  if (clean) await env.SYNC.delete(`upload/${clean}`);
  return json({ ok: true });
}
