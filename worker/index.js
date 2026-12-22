// Runs in front of the public bucket: shows the page at / and takes uploads at /upload/<key>.
// Everything else on the domain is served by R2 directly. An uploaded archive file can be
// neither replaced nor deleted from here.
import page from './page.html';

const KEY = /^\d{4}\/\d\d\/\d\d\/\d{8}-\d{4}\.swimpack$/;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

async function allowed(req, env) {
  const h = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([h(req.headers.get('authorization') || ''), h(`Bearer ${env.UPLOAD_SECRET}`)]);
  return !!env.UPLOAD_SECRET && crypto.subtle.timingSafeEqual(a, b);
}

const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const put = (env, key, o) => env.BUCKET.put(key, JSON.stringify(o), { httpMetadata: { contentType: 'application/json', cacheControl: 'public, max-age=60' } });

// The listing is rebuilt from the bucket after every upload, so it cannot drift from it.
async function reindex(env, month) {
  const files = [];
  for (let cursor; ;) {
    const l = await env.BUCKET.list({ prefix: `${month}/`, include: ['customMetadata'], cursor });
    for (const o of l.objects) if (KEY.test(o.key)) files.push({ key: o.key, bytes: o.size, ...JSON.parse(o.customMetadata.meta) });
    if (!l.truncated) break;
    cursor = l.cursor;
  }
  await put(env, `${month}/index.json`, { month, files });
  const top = await (await env.BUCKET.get('index.json'))?.json() ?? { months: [] };
  const sum = (k) => files.reduce((a, f) => a + f[k], 0);
  top.months = [...top.months.filter((m) => m.month !== month), { month, files: files.length, bytes: sum('bytes'), rawBytes: sum('rawBytes'), messages: sum('messages') }].sort((a, b) => (a.month < b.month ? -1 : 1));
  top.updated = Date.now();
  await put(env, 'index.json', top);
}

// ---------- alerts ----------
//
// Runs on a schedule. When the newest file is too old it sends a Telegram message, repeats it
// once a day, and sends another when files arrive again. `status.json` remembers what was sent.

const ago = (ms) => (ms < 48 * 3600e3 ? `${(ms / 3600e3).toFixed(1)} hours` : `${Math.round(ms / 86400e3)} days`);

async function tell(env, text) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT, text, link_preview_options: { is_disabled: true } }),
  });
  if (!r.ok) throw new Error(`Telegram answered ${r.status}`);
}

async function check(env, now) {
  if (!env.TELEGRAM_TOKEN || !env.TELEGRAM_CHAT) return;
  const read = async (k) => (await env.BUCKET.get(k))?.json();
  const month = (await read('index.json'))?.months.at(-1)?.month;
  if (!month) return;
  const newest = (await read(`${month}/index.json`)).files.at(-1), age = now - newest.last;
  const was = await read('status.json') ?? { late: false, sent: 0 };
  const late = age > env.LATE_MINUTES * 60e3;
  if (late && (!was.late || now - was.sent > 24 * 3600e3)) {
    await tell(env, `swimdump: no new file for ${ago(age)}. The newest one is ${newest.key.split('/').pop()}.\n\nCheck the server: journalctl -u swimdump-collect -u swimdump-pack -n 50\nIf it cannot connect, check that the SWIM subscription is still active.`);
    await put(env, 'status.json', { late: true, sent: now });
  } else if (!late && was.late) {
    await tell(env, `swimdump: files are arriving again. The newest one is ${newest.key.split('/').pop()}.`);
    await put(env, 'status.json', { late: false, sent: now });
  }
}

export default {
  async scheduled(event, env) { await check(env, event.scheduledTime); },
  async fetch(req, env) {
    const p = new URL(req.url).pathname;
    if (p === '/' && (req.method === 'GET' || req.method === 'HEAD')) return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' } });
    if (!p.startsWith('/upload/') || req.method !== 'PUT') return json({ error: 'not found' }, 404);
    if (!await allowed(req, env)) return json({ error: 'not allowed' }, 403);
    const key = p.slice(8);
    if (!KEY.test(key)) return json({ error: 'bad key' }, 400);
    const meta = JSON.parse(req.headers.get('x-meta'));
    let o = await env.BUCKET.put(key, req.body, { onlyIf: { etagDoesNotMatch: '*' }, sha256: meta.sha256, customMetadata: { meta: JSON.stringify(meta) }, httpMetadata: { contentType: 'application/octet-stream', cacheControl: 'public, max-age=31536000, immutable' } });
    if (!o) { // already there: fine when it is the same file
      o = await env.BUCKET.head(key);
      if (!o || hex(o.checksums.sha256) !== meta.sha256) return json({ error: 'a different file is stored under this name' }, 409);
    }
    await reindex(env, key.slice(0, 7));
    return json({ key, size: o.size, sha256: hex(o.checksums.sha256) });
  },
};
