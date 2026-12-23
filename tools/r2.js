// A small client for R2's S3 interface, using the Cloudflare API token of the environment.
import crypto from 'node:crypto';

const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env;
if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are needed');
const host = `${account}.r2.cloudflarestorage.com`;
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex'), mac = (k, x) => crypto.createHmac('sha256', k).update(x).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

let id; // an API token is also an S3 key: its id, and the hash of its value
const keyId = () => (id ??= fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/tokens/verify`, { headers: { authorization: `Bearer ${token}` } })
  .then((r) => r.json()).then((j) => j.result?.id ?? Promise.reject(new Error('the API token could not be verified'))));

async function call(method, path, { query = {}, headers = {}, body } = {}) {
  const now = new Date().toISOString().replace(/[-:]|\.\d+/g, ''), day = now.slice(0, 8), scope = `${day}/auto/s3/aws4_request`;
  const h = { ...headers, host, 'x-amz-date': now, 'x-amz-content-sha256': sha(body ?? '') }, names = Object.keys(h).sort();
  const url = '/' + path.split('/').map(enc).join('/'), q = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k])}`).join('&');
  const req = [method, url, q, ...names.map((n) => `${n}:${h[n]}`), '', names.join(';'), h['x-amz-content-sha256']].join('\n');
  const key = ['auto', 's3', 'aws4_request'].reduce(mac, mac('AWS4' + sha(token), day));
  const sig = mac(key, ['AWS4-HMAC-SHA256', now, scope, sha(req)].join('\n')).toString('hex');
  delete h.host;
  const r = await fetch(`https://${host}${url}${q && '?' + q}`, { method, body, signal: AbortSignal.timeout(300e3), headers: { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${await keyId()}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}` } });
  if (!r.ok && r.status !== 404) throw new Error(`${method} ${path}: ${r.status} ${(await r.text()).slice(0, 300)}`);
  return r;
}

export const bucket = (name) => ({
  async list(prefix = '') {
    const keys = [];
    for (let next; ;) {
      const x = await (await call('GET', name, { query: { 'list-type': '2', prefix, ...(next && { 'continuation-token': next }) } })).text();
      for (const m of x.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(m[1]);
      next = /<NextContinuationToken>([^<]*)</.exec(x)?.[1];
      if (!next) return keys;
    }
  },
  /** { body, meta }, or null when there is no such object. */
  async get(key, method = 'GET') {
    const r = await call(method, `${name}/${key}`);
    if (r.status === 404) return null;
    const meta = r.headers.get('x-amz-meta-meta');
    return { body: Buffer.from(await r.arrayBuffer()), meta: meta && JSON.parse(meta) };
  },
  head(key) { return this.get(key, 'HEAD'); },
  async put(key, body, meta, cache = 'private, no-store') {
    const h = { 'content-type': meta ? 'application/octet-stream' : 'application/json', 'cache-control': cache };
    if (meta) h['x-amz-meta-meta'] = JSON.stringify(meta);
    await call('PUT', `${name}/${key}`, { body, headers: h });
    const back = await this.get(key);
    if (!back || sha(back.body) !== sha(body)) throw new Error(`${name}/${key}: the stored object differs`);
  },
  async delete(key) { await call('DELETE', `${name}/${key}`); },
});
