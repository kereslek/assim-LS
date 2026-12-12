// A tiny S3 server for tests (path-style, one process, in memory): enough of ListObjects (v1 and v2, with a delimiter),
// PutObject, HeadObject, GetObject and DeleteObject for rclone's s3 backend to list, copy, cat and delete. Signatures are
// not checked; the access key id each request was signed with is recorded (test/offsite.test.mjs checks it is the one
// given in the environment; GET /__seen answers them). rclone runs synchronously in the tests, so the server runs in its own
// process: `node test/fakes/s3.mjs` prints "listening <url>". Made-up data only.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function fakeS3({ buckets = ['assim-ls-backups'] } = {}) {
  const store = new Map(buckets.map((b) => [b, new Map()]));   // bucket -> key -> { body, etag, time, meta }
  const seen = { keys: new Set(), requests: [] };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const parts = u.pathname.split('/').filter((x, i) => i > 0);
    const bucket = decodeURIComponent(parts[0] || ''), key = parts.slice(1).map(decodeURIComponent).join('/');
    const m = /Credential=([^/]+)\//.exec(String(req.headers.authorization || ''));
    if (m) seen.keys.add(m[1]);
    seen.requests.push(`${req.method} ${bucket}${key ? '/' + key : ''}`);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (u.pathname === '/__reset') { seen.requests.length = 0; res.writeHead(200); res.end('ok'); return; }
      if (u.pathname === '/__seen') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ keys: [...seen.keys], requests: seen.requests })); return; }
      const b = store.get(bucket);
      if (!b) { res.writeHead(404, { 'content-type': 'application/xml' }); res.end('<Error><Code>NoSuchBucket</Code></Error>'); return; }
      const head = (o) => ({ 'content-length': o.body.length, etag: `"${o.etag}"`, 'last-modified': new Date(o.time).toUTCString(), 'content-type': 'application/octet-stream', ...o.meta });
      if (!key && req.method === 'GET') {
        const prefix = u.searchParams.get('prefix') || '', delim = u.searchParams.get('delimiter') || '';
        const contents = [], prefixes = new Set();
        for (const [k, o] of [...b.entries()].sort(([x], [y]) => (x < y ? -1 : 1))) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length), cut = delim ? rest.indexOf(delim) : -1;
          if (cut >= 0) prefixes.add(prefix + rest.slice(0, cut + delim.length));
          else contents.push(`<Contents><Key>${xml(k)}</Key><LastModified>${new Date(o.time).toISOString()}</LastModified><ETag>&quot;${o.etag}&quot;</ETag><Size>${o.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`);
        }
        const body = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xml(bucket)}</Name><Prefix>${xml(prefix)}</Prefix>`
          + `<KeyCount>${contents.length + prefixes.size}</KeyCount><MaxKeys>1000</MaxKeys>${delim ? `<Delimiter>${xml(delim)}</Delimiter>` : ''}<IsTruncated>false</IsTruncated>`
          + contents.join('') + [...prefixes].map((p) => `<CommonPrefixes><Prefix>${xml(p)}</Prefix></CommonPrefixes>`).join('') + '</ListBucketResult>';
        res.writeHead(200, { 'content-type': 'application/xml' }); res.end(body); return;
      }
      if (req.method === 'PUT' && key) {
        const body = Buffer.concat(chunks);
        const meta = Object.fromEntries(Object.entries(req.headers).filter(([h]) => h.startsWith('x-amz-meta-')));
        const o = { body, etag: crypto.createHash('md5').update(body).digest('hex'), time: Date.now(), meta };
        b.set(key, o);
        res.writeHead(200, { etag: `"${o.etag}"` }); res.end(); return;
      }
      const o = b.get(key);
      if (req.method === 'HEAD') { if (!o) { res.writeHead(404); res.end(); return; } res.writeHead(200, head(o)); res.end(); return; }
      if (req.method === 'GET') {
        if (!o) { res.writeHead(404, { 'content-type': 'application/xml' }); res.end('<Error><Code>NoSuchKey</Code></Error>'); return; }
        res.writeHead(200, head(o)); res.end(o.body); return;
      }
      if (req.method === 'DELETE') { b.delete(key); res.writeHead(204); res.end(); return; }
      res.writeHead(400); res.end();
    });
  });
  return {
    store, seen,
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s3 = fakeS3();
  s3.listen().then((url) => console.log(`listening ${url}`));
}
