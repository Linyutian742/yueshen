// YueShen Kernel - Cloudflare Pages Functions (catch-all route).
// Official rules applied:
//   - /functions lives at the Pages project root, not inside the static output dir.
//   - onRequest(context) must return a Response or Promise<Response>.
//   - File-based routing: [[path]].js matches any depth.
// Routes: /update.json /api/status /api/sync /api/probe /download[/<tag>/<apk>]
// Storage: D1 (metadata, binding DB) + Workers KV (small JSON cache, binding META_KV).
// APK bytes are cached in KV as ONE value (25 MiB cap, APK <10 MB): no chunking,
// no history. /download/ serves that local copy; on a miss it proxies the
// release and saves one copy for all later users.
// Both bindings are OPTIONAL: without them the site degrades to realtime
// GitHub detection + same-origin proxying, so deployment never fails on a missing ID.

const OWNER = 'Linyutian742';
const REPO = 'yueshen-app';
const BRANCH = 'main';
const RAW_JSON = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/update/update.json`;
const GH_API = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
const APK_DOWNLOAD_TPL = `https://github.com/${OWNER}/${REPO}/releases/download/`;
const MIRRORS = [
  'https://gh-proxy.com/',
  'https://ghproxy.net/',
  'https://hub.gitmirror.com/',
  'https://ghproxy.click/',
  'https://ghfast.top/',
  'https://mirror.ghproxy.com/'
];
const TIMEOUT = 8000;
const KV_MANIFEST_KEY = 'manifest:v1';
const KV_RESOLVE_PREFIX = 'resolve:v1:';
/* APK byte cache: KV caps a value at 25 MiB, so a release is split into
   1 MiB chunks. D1 keeps only metadata; the bytes live here, on this site. */
/* One APK is a few MB (<10 MB), well under the 25 MiB KV value cap: stored
   as ONE key, no chunking, no history. A new version overwrites this key. */
const KV_APK_KEY = 'apk:v1:current';       // -> ArrayBuffer (the whole APK)
const KV_APK_META_KEY = 'apkmeta:v1:current'; // -> {complete,tag,name,size,sha256,...}
const KV_CHECK_KEY = 'check:v1';       // throttle for query-triggered GitHub polling
const CHECK_INTERVAL = 1800000;        // 30 min: aligned with the Cron Worker, ~48 KV writes/day max
const MAX_CACHE_BYTES = 24 * 1024 * 1024;  // KV single value cap is 25 MiB; leave 1 MiB headroom
const EDGE_TTL = 'public, max-age=31536000, immutable';  // versioned URL -> CDN serves later users with ZERO invocations
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const APK_NAME_RE = /^yueshen-kernel-[A-Za-z0-9._-]+\.apk$/;

/* Operations console: no link from the public site, 404 by default.
   Only reachable when CONSOLE_KEY is configured and the request carries a
   matching ?k= value or X-YS-Console-Key header.
   /update.json and /download/ are APP data endpoints and stay public. */
const CONSOLE_PATHS = ['/console.html', '/console', '/mirror', '/mirror.html', '/_console'];
function consoleKey(request) {
  return new URL(request.url).searchParams.get('k')
      || request.headers.get('x-ys-console-key') || '';
}
function consoleAllowed(request, env) {
  const k = env.CONSOLE_KEY;
  return !!k && consoleKey(request) === k;
}
const notFound = () => new Response('404 Not Found\n', {
  status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
});

/* ---------------- helpers ---------------- */

const json = (obj, headers = {}, status = 200) => new Response(JSON.stringify(obj, null, 2) + '\n', {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', ...headers }
});

async function getText(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': 'YueShen-Update-Mirror/1.0', 'Accept': 'application/vnd.github+json, application/json' },
    signal: AbortSignal.timeout(TIMEOUT)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} @ ${url}`);
  return r.text();
}

async function getJson(url) {
  const d = JSON.parse(await getText(url));
  if (!d || typeof d !== 'object') throw new Error('Response is not a JSON object');
  return d;
}

function vt(v) {
  return String(v || '').replace(/^v/, '').split('.').map(x => parseInt(x, 10) || 0);
}
function cmp(a, b) {
  const x = vt(a), y = vt(b);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); }
  return 0;
}
const tagOf = v => 'v' + String(v || '').replace(/^v/, '');
const safeName = s => typeof s === 'string' && s.length <= 180 && !/[\\/\x00-\x1f]/.test(s) && s !== '.' && s !== '..';

/* ---------------- D1 metadata + KV small-JSON cache ---------------- */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS releases (
     tag TEXT PRIMARY KEY,
     version TEXT NOT NULL,
     version_code INTEGER NOT NULL DEFAULT 0,
     manifest_json TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'ready',
     published_at INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS assets (
     tag TEXT NOT NULL,
     name TEXT NOT NULL,
     size INTEGER NOT NULL DEFAULT 0,
     sha256 TEXT NOT NULL DEFAULT '',
     upstream_url TEXT NOT NULL,
     PRIMARY KEY (tag, name)
   )`,
  `CREATE TABLE IF NOT EXISTS sync_locks (
     name TEXT PRIMARY KEY,
     owner TEXT NOT NULL DEFAULT '',
     expires_at INTEGER NOT NULL DEFAULT 0,
     updated_at INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS idx_releases_status ON releases(status, published_at DESC)`
];

let schemaPromise = null;
/** Returns the D1 binding once per isolate, or null when unbound/broken. */
async function db(env) {
  if (!env.DB || !env.DB.prepare) return null;
  if (!schemaPromise) {
    schemaPromise = (async () => {
      try {
        await env.DB.batch(SCHEMA.map(sql => env.DB.prepare(sql)));
        return true;
      } catch (e) {
        return false;
      }
    })();
  }
  if (!(await schemaPromise)) { schemaPromise = null; return null; }
  return env.DB;
}

async function first(D, sql, ...args) {
  try { return await D.prepare(sql).bind(...args).first(); } catch (e) { return null; }
}
async function run(D, sql, ...args) {
  try { return await D.prepare(sql).bind(...args).run(); } catch (e) { return null; }
}
async function batch(D, statements) {
  try { await D.batch(statements); return true; } catch (e) { return false; }
}

async function kvGet(env, key) {
  if (!env.META_KV || !env.META_KV.get) return null;
  try {
    const v = await env.META_KV.get(key, 'json');
    return (v && typeof v === 'object') ? v : null;
  } catch (e) { return null; }
}
/** Only called on a real version change: KV allows 1 write/second/key. */
async function kvPut(env, key, value) {
  if (!env.META_KV || !env.META_KV.put) return false;
  try { await env.META_KV.put(key, JSON.stringify(value), { expirationTtl: 600 }); return true; }
  catch (e) { return false; }
}
/** Persistent JSON (no TTL): cache bookkeeping must outlive the 10-min manifest cache. */
async function kvJsonPut(env, key, value) {
  if (!env.META_KV || !env.META_KV.put) return false;
  try { await env.META_KV.put(key, JSON.stringify(value)); return true; }
  catch (e) { return false; }
}
async function kvBytes(env, key) {
  if (!env.META_KV || !env.META_KV.get) return null;
  try { return await env.META_KV.get(key, 'arrayBuffer'); } catch (e) { return null; }
}
async function kvBytesPut(env, key, buf) {
  if (!env.META_KV || !env.META_KV.put) return false;
  try { await env.META_KV.put(key, buf); return true; }
  catch (e) { return false; }
}
const apkMeta = env => kvGet(env, KV_APK_META_KEY);

/* ---------------- read real state from GitHub ---------------- */

async function remoteManifest() {
  const d = await getJson(RAW_JSON);
  if (!d.version) throw new Error('Repo manifest has no version');
  return d;
}

async function githubRelease() {
  const d = await getJson(GH_API);
  const assets = Array.isArray(d.assets) ? d.assets : [];
  const apk = assets.find(a => /\.apk$/i.test(a.name || ''));
  let digest = apk && apk.digest ? String(apk.digest).replace(/^sha256:/i, '').toLowerCase() : '';
  if (digest && !/^[0-9a-f]{64}$/.test(digest)) digest = '';
  return {
    tag: d.tag_name || '',
    version: String(d.tag_name || '').replace(/^v/, ''),
    publishedAt: d.published_at || '',
    apkName: apk ? apk.name : '',
    apkUrl: apk ? apk.browser_download_url : '',
    size: apk ? (apk.size || 0) : 0,
    digest,
    notes: d.body || ''
  };
}

/** Rewrite the manifest so apk points at this site. */
function localize(manifest, origin, tag, apkName, extra) {
  const d = JSON.parse(JSON.stringify(manifest || {}));
  if (origin && apkName) {
    d.apk = `${origin}/download/${tagOf(tag || d.version)}/${apkName}`;
    d.cfBase = origin;
    d.mirrorOf = RAW_JSON;
  }
  d.servedBy = 'cloudflare-pages-functions';
  return Object.assign(d, extra || {});
}

/** A cached manifest may have been built under another origin (e.g. pages.dev
    before the custom domain was bound). Always re-point apk at THIS origin so
    the APP and the website never hand the browser an external download URL. */
function relocalizeApk(doc, origin) {
  if (!origin || !doc) return doc;
  const raw = String(doc.apk || '');
  const m = raw.match(/\/download\/([^/]+)\/([^/]+)$/);
  if (m) doc.apk = `${origin}/download/${m[1]}/${m[2]}`;
  else if (raw) {
    const name = raw.split('/').pop();
    if (APK_NAME_RE.test(name)) doc.apk = `${origin}/download/${tagOf(doc.version)}/${name}`;
  }
  doc.cfBase = origin;
  return doc;
}

/* ---------------- /api/status ---------------- */

async function status(env, origin) {
  const checkedAt = new Date().toISOString();
  const out = { ok: true, checkedAt, repo: `${OWNER}/${REPO}`, branch: BRANCH, origin: origin || '',
    d1: !!env.DB, kv: !!env.META_KV, r2: false };
  const tasks = [
    ['manifest', async () => { out.manifest = await remoteManifest(); }],
    ['release', async () => { out.release = await githubRelease(); }]
  ];
  const results = await Promise.allSettled(tasks.map(([, f]) => f()));
  results.forEach((r, i) => { if (r.status === 'rejected') out[tasks[i][0] + 'Error'] = String(r.reason && r.reason.message || r.reason); });

  const D = await db(env);
  let row = null;
  if (D) {
    row = await first(D, `SELECT r.tag, r.version, r.status, r.updated_at,
                                 a.name AS apk_name, a.size, a.sha256, a.upstream_url
                          FROM releases r JOIN assets a ON a.tag = r.tag
                         WHERE r.status = 'ready'
                         ORDER BY r.published_at DESC, r.updated_at DESC LIMIT 1`);
  }
  if (!row) row = await kvGet(env, KV_MANIFEST_KEY);
  out.state = row ? {
    version: row.version || '', tag: row.tag || '', apkName: row.apk_name || '',
    size: row.size || 0, sha256: row.sha256 || '', syncedAt: new Date(row.updated_at || 0).toISOString()
  } : null;

  const gv = (out.manifest && out.manifest.version) || (out.release && out.release.version) || '';
  const lv = out.state && out.state.version;
  out.githubVersion = gv;
  out.localVersion = lv || '';
  out.needSync = !!(gv && (!lv || cmp(gv, lv) > 0 || !out.state));
  out.hasLocalObject = !!(row && row.upstream_url);
  out.localSize = row ? (row.size || 0) : 0;
  const cm = (out.state && out.state.tag && out.state.apkName)
    ? await apkMeta(env) : null;
  out.hasLocalApk = !!(cm && cm.complete);
  out.apkChunks = cm && cm.complete ? 1 : 0;
  out.apkCachedAt = cm && cm.complete ? cm.cachedAt : '';
  out.downloadUrl = origin ? `${origin}/download/${tagOf(gv)}/${(out.release && out.release.apkName) || ''}` : '';
  return out;
}

/* ---------------- /api/sync : detect, pull metadata, save ---------------- */

async function acquireLock(D) {
  if (!D) return '';
  const now = Date.now(), owner = crypto.randomUUID(), exp = now + 120000;
  await run(D, `INSERT OR IGNORE INTO sync_locks(name, owner, expires_at, updated_at)
                VALUES('default', '', 0, ?)`, now);
  const r = await run(D, `UPDATE sync_locks SET owner=?, expires_at=?, updated_at=?
                          WHERE name='default' AND expires_at < ?`, owner, exp, now, now);
  const changes = r && (r.meta && r.meta.changes !== undefined ? r.meta.changes : r.changes);
  return changes === 0 ? null : owner;   // null = another sync is running
}

async function sync(env, origin) {
  const t0 = Date.now();
  const log = [];
  const say = m => log.push(m);
  let curTag = '', curApkName = '';
  const done = o => Object.assign({ ok: true, changed: false, log, tag: curTag || undefined,
    apkName: curApkName || undefined, ms: Date.now() - t0,
    checkedAt: new Date().toISOString() }, o);

  const D = await db(env);
  const owner = await acquireLock(D);
  if (owner === null) return done({ skipped: 'locked' });
  const releaseLock = async () => { if (owner) await run(D, `UPDATE sync_locks SET owner='', expires_at=0
    WHERE name='default' AND owner=?`, owner); };

  let manifest, release;
  try {
    [manifest, release] = await Promise.all([remoteManifest(), githubRelease()]);
    say(`读取仓库清单成功：v${manifest.version}（code ${manifest.versionCode || '-'}）`);
    say(`读取 GitHub Releases 成功：tag ${release.tag || '(none)'}，APK ${release.apkName || '(none)'}`);
  } catch (e) {
    await releaseLock();
    return { ok: false, changed: false, log: [...log, '读取 GitHub 失败：' + String(e && e.message || e)],
      ms: Date.now() - t0, checkedAt: new Date().toISOString() };
  }

  const version = manifest.version || release.version;
  const tag = tagOf(release.tag || version);
  const apkName = release.apkName || (manifest.apk || '').split('/').pop() || `yueshen-kernel-${tag}.apk`;
  const apkUrl = release.apkUrl || manifest.apk || `${APK_DOWNLOAD_TPL}${tag}/${apkName}`;
  curTag = tag; curApkName = apkName;
  const size = release.size || 0;
  const digest = release.digest || (manifest.sha256 ? String(manifest.sha256).toLowerCase() : '');

  if (!TAG_RE.test(tag) || !safeName(apkName)) {
    await releaseLock();
    return { ok: false, changed: false, version, tag,
      log: [...log, '版本标签或文件名不合法，已阻止保存'], ms: Date.now() - t0, checkedAt: new Date().toISOString() };
  }
  if (manifest.sha256 && digest && String(manifest.sha256).toLowerCase() !== digest) {
    await releaseLock();
    return { ok: false, changed: false, version, tag,
      log: [...log, `SHA-256 不匹配，已阻止保存：期望 ${manifest.sha256}，实得 ${digest}`],
      ms: Date.now() - t0, checkedAt: new Date().toISOString() };
  }

  const existing = D ? await first(D, `SELECT r.tag, r.version, a.name, a.sha256, a.upstream_url
      FROM releases r JOIN assets a ON a.tag=r.tag WHERE r.status='ready' AND a.tag=? AND a.name=?`, tag, apkName) : null;
  if (existing && existing.version === version && (!digest || existing.sha256 === digest)) {
    say(`已是最新：v${version} 已记录在 D1，无需重复拉取`);
    await releaseLock();
    const cached = await kvGet(env, KV_MANIFEST_KEY);
    return done({ version, tag, size: existing.size || size, sha256: existing.sha256 || digest, manifest: cached });
  }

  say(`发现新版本 v${version}，开始从 GitHub 拉取安装包信息 …`);
  const localized = localize(manifest, origin, tag, apkName);
  if (!localized.sha256) localized.sha256 = digest;   // fill in the real digest when provided
  localized.syncedAt = new Date().toISOString();

  if (D) {
    const now = Date.now();
    const okWrite = await batch(D, [
      D.prepare(`INSERT OR REPLACE INTO releases
        (tag, version, version_code, manifest_json, status, published_at, created_at, updated_at)
        VALUES(?, ?, ?, ?, 'ready', ?, ?, ?)`)
        .bind(tag, version, manifest.versionCode || 0, JSON.stringify(manifest),
              Date.parse(release.publishedAt) || now, now, now),
      D.prepare(`INSERT OR REPLACE INTO assets (tag, name, size, sha256, upstream_url)
        VALUES(?, ?, ?, ?, ?)`).bind(tag, apkName, size, digest, apkUrl),
      D.prepare(`UPDATE releases SET status='archived' WHERE tag<>? AND status='ready'`).bind(tag)
    ]);
    if (!okWrite) {
      await releaseLock();
      return { ok: false, changed: false, version, tag,
        log: [...log, '写入 D1 失败，已阻止发布新版本'], ms: Date.now() - t0, checkedAt: new Date().toISOString() };
    }
    say(`已把 v${version} 的版本信息保存到 D1（releases / assets）`);
  }
  await kvPut(env, KV_MANIFEST_KEY, localized);
  await kvPut(env, KV_RESOLVE_PREFIX + tag + ':' + apkName,
    { tag, name: apkName, upstream_url: apkUrl, size, sha256: digest });
  say('已更新本站 /update.json 缓存，APP 可从本站 /download/ 拉取安装包');
  await releaseLock();

  return done({ changed: true, version, tag, size, sha256: digest, manifest: localized });
}

/* ---------------- /update.json : manifest for the APP ---------------- */

async function manifestResponse(request, env, origin) {
  const D = await db(env);
  let doc = null, source = '';
  if (D) {
    const row = await first(D, `SELECT r.tag, r.version, r.manifest_json, a.name AS apk_name,
                                       a.sha256, a.size, a.upstream_url
                                FROM releases r JOIN assets a ON a.tag = r.tag
                               WHERE r.status = 'ready'
                               ORDER BY r.published_at DESC, r.updated_at DESC LIMIT 1`);
    if (row && row.manifest_json) {
      try {
        doc = localize(JSON.parse(row.manifest_json), origin, row.tag, row.apk_name);
        if (!doc.sha256) doc.sha256 = row.sha256 || '';
        doc.syncedAt = new Date().toISOString();
        source = 'd1-mirror';
      } catch (e) { doc = null; }
    }
  }
  if (!doc) { doc = await kvGet(env, KV_MANIFEST_KEY); if (doc) source = 'kv-cache'; }
  if (!doc) {
    try {
      const m = await remoteManifest();
      // Derive the APK name from the raw manifest: one fewer GitHub API call on
      // a cold start (the unauthenticated releases API is limited to 60/hour).
      const name = String(m.apk || '').split('/').pop() || '';
      doc = localize(m, origin, m.version, APK_NAME_RE.test(name) ? name : '');
      source = 'github-raw-realtime';
    } catch (e) {
      return json({ ok: false, error: String(e && e.message || e), source: RAW_JSON },
        { 'Cache-Control': 'no-store' }, 502);
    }
  }
  relocalizeApk(doc, origin);
  const etag = `"${doc.version}-${String(doc.sha256 || '').slice(0, 16)}-${doc.publishedAt || ''}"`;
  const cache = 'public, max-age=0, s-maxage=300, must-revalidate';
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers: { 'ETag': etag, 'Cache-Control': cache, 'X-Update-Source': source } });
  }
  return json(doc, { 'Cache-Control': cache, 'X-Update-Source': source, 'ETag': etag });
}

/* ---------------- APK byte cache in Workers KV (single value) ----------------
   The APK is <10 MB and the KV value cap is 25 MiB, so one key holds the whole
   file. No chunking and no history: a new release simply overwrites the key.
   The meta key is invalidated BEFORE the bytes are written and only published
   with complete:true AFTER, so readers never see a half-written copy. */

const KV_APK_LOCK = 'apkcachelk:v1:';
/* One shared wall-clock budget for ALL upstream candidates. Without it a
   missing Release made us serially wait 30s + 6x8s = 78s and Cloudflare's
   gateway killed the response with its own English 502 page. We now always
   answer first, with our own Chinese 502, well inside the platform limit. */
const UPSTREAM_BUDGET_MS = 9000;

/** Two-tier race with ONE shared wall-clock budget.
    Tier 1: the official GitHub asset alone (normal case = exactly 1 subrequest,
    so no wasted quota). Tier 2: only when tier 1 failed, all CN mirrors at
    once, capped by the remaining budget. The winner's body is left alive;
    every loser is aborted. We always answer well inside the platform limit. */
async function firstUsable(candidates, optFor, accept) {
  const deadline = Date.now() + UPSTREAM_BUDGET_MS;
  const left = () => Math.max(500, deadline - Date.now());
  const ctrls = [];
  const mk = i => { const c = new AbortController(); ctrls.push([i, c]); return c; };
  const attempt = async (i, c, ms) => {
    const t = setTimeout(() => { try { c.abort(); } catch (e) {} }, ms);
    try {
      const r = await fetch(candidates[i], { ...optFor(i), signal: c.signal });
      if (!accept(r)) throw new Error('unusable');
      return { r, i };
    } catch (e) { return null; }
    finally { clearTimeout(t); }
  };

  // Tier 1 - official only.
  const c0 = mk(0);
  const official = await attempt(0, c0, Math.min(6000, left()));
  if (official) return official;
  if (candidates.length === 1) return null;

  // Tier 2 - mirrors concurrently, still inside the same total budget.
  const tasks = candidates.slice(1).map((u, k) => attempt(k + 1, mk(k + 1), left()));
  const anyP = Promise.any(tasks).then(v => v || Promise.reject(new Error('none'))).catch(() => null);
  tasks.forEach(t => t.catch(() => {}));
  let timer;
  const budgetP = new Promise(res => { timer = setTimeout(() => res(null), left()); });
  const out = await Promise.race([anyP, budgetP]);
  clearTimeout(timer);
  const keep = out ? out.i : -1;
  ctrls.forEach(([i, c]) => { if (i !== keep) { try { c.abort(); } catch (e) {} } });
  return out;
}

function parseRange(header, size) {
  if (!header || !size) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null;
  let start, end;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (!n || n <= 0) return null;
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return { start, end };
}

/** One KV read returns the whole cached APK; Range is sliced in memory. */
function cachedBody(buf, start, end) {
  return new Uint8Array(buf).slice(start, end + 1);
}

function apkHeaders(name, meta, range) {
  const out = new Headers();
  out.set('Content-Type', 'application/vnd.android.package-archive');
  out.set('Content-Disposition', `attachment; filename="${name}"`);
  out.set('Accept-Ranges', 'bytes');
  out.set('Cache-Control', 'private, no-store');
  out.set('X-Served-By', 'cloudflare-apk-cache');
  out.set('X-Cache', 'HIT');
  if (meta && meta.sha256) out.set('X-Content-Sha256', meta.sha256);
  if (range) {
    out.set('Content-Range', `bytes ${range.start}-${range.end}/${meta.size}`);
    out.set('Content-Length', String(range.end - range.start + 1));
  } else if (meta) out.set('Content-Length', String(meta.size));
  return out;
}

/** Buffer once (<10 MB), then store ONE KV value. No chunk loop. */
async function cacheUpstreamBody(env, tag, name, body, digest, upstream) {
  if (!env.META_KV || !env.META_KV.put || !body) return null;
  // Another isolate may have finished the same copy while we were fetching.
  const done = await apkMeta(env);
  if (done && done.complete && done.tag === tag && done.name === name) return done;
  let buf;
  try { buf = await new Response(body).arrayBuffer(); }
  catch (e) { return null; }
  if (!buf || !buf.byteLength || buf.byteLength > MAX_CACHE_BYTES) return null;
  // Invalidate first: a concurrent reader must not pair old meta with new bytes.
  await kvJsonPut(env, KV_APK_META_KEY,
    { complete: false, tag, name, replacedAt: new Date().toISOString() });
  if (!(await kvBytesPut(env, KV_APK_KEY, buf))) return null;
  const meta = { complete: true, tag, name, chunks: 1, size: buf.byteLength,
    sha256: digest || '', upstream: upstream || '', cachedAt: new Date().toISOString() };
  if (!(await kvJsonPut(env, KV_APK_META_KEY, meta))) return null;
  return meta;
}

async function cacheThrottled(env, tag, name) {
  const lk = await kvGet(env, KV_APK_LOCK + tag + ':' + name);
  return !!(lk && Date.now() - (lk.at || 0) < CHECK_INTERVAL);
}

/** Fetch the release bytes on the server and store one copy for all later users. */
async function ensureApkCached(env, tag, name, digest) {
  const existing = await apkMeta(env);
  if (existing && existing.complete && existing.tag === tag && existing.name === name) return 'hit';
  if (!env.META_KV || !env.META_KV.put) return 'no-kv';
  if (await cacheThrottled(env, tag, name)) return 'throttled';
  await kvPut(env, KV_APK_LOCK + tag + ':' + name, { at: Date.now() });

  const upstreamUrl = `${APK_DOWNLOAD_TPL}${tag}/${name}`;
  const candidates = [upstreamUrl, ...MIRRORS.map(m => m + upstreamUrl)];
  const win = await firstUsable(candidates,
    () => ({ headers: { 'User-Agent': 'YueShen-Update-Mirror/1.0' }, redirect: 'follow' }),
    r => r.ok && !!r.body);
  if (!win) return 'failed';
  const meta = await cacheUpstreamBody(env, tag, name, win.r.body, digest, upstreamUrl);
  return meta ? 'cached' : 'failed';
}

/* ---------------- query-triggered auto check ----------------
   Every /update.json request schedules (waitUntil) a throttled GitHub check.
   If a newer release exists and its APK has no local copy, the upstream link
   is recorded and this site proxies the bytes into its own single-value cache.
   The current user keeps getting a fast normal response; the cache is ready
   for every later user. */
async function autoCheckOnQuery(env, origin) {
  if (!env.META_KV || !env.META_KV.put) return { skipped: 'no-kv' };
  const last = await kvGet(env, KV_CHECK_KEY);
  const now = Date.now();
  if (last && now - (last.at || 0) < CHECK_INTERVAL) return { skipped: 'throttled' };
  await kvJsonPut(env, KV_CHECK_KEY, { at: now });   // no TTL: a 30-min lease must not expire in 10 min
  try {
    const r = await sync(env, origin);
    if (!r.ok || !r.tag || !r.apkName) return { ok: false, reason: 'sync-failed' };
    if (!TAG_RE.test(r.tag) || !APK_NAME_RE.test(r.apkName)) return { ok: false, reason: 'bad-name' };
    const cached = await ensureApkCached(env, r.tag, r.apkName, r.sha256 || '');
    return { ok: true, version: r.version, tag: r.tag, apkName: r.apkName, cache: cached };
  } catch (e) {
    return { ok: false, reason: String(e && e.message || e) };
  }
}

/* ---------------- /download : same-origin streaming download ----------------
   The browser NEVER navigates to github.com. Cache first; on a miss this site
   proxies the upstream (GitHub, then CN mirrors), streams to the user AND
   simultaneously saves one local copy for all later users. */

/* ---------------- Cloudflare edge / region cache ----------------
   caches.default is a zero-quota regional cache: a hit costs no KV read,
   no GitHub subrequest and no D1 query. On top of that, a long public
   Cache-Control lets the CDN answer later users without invoking this
   Function at all (zero daily request-quota consumption). */
function edgeCache() {
  try { return (typeof caches !== 'undefined' && caches.default) ? caches.default : null; }
  catch (e) { return null; }
}
async function cacheGet(url) {
  const c = edgeCache(); if (!c) return null;
  try { return await c.match(new Request(url, { method: 'GET' })); } catch (e) { return null; }
}
async function cachePut(url, headers, body) {
  const c = edgeCache(); if (!c) return false;
  try {
    await c.put(new Request(url, { method: 'GET' }), new Response(body, { status: 200, headers }));
    return true;
  } catch (e) { return false; }
}
/** Stream a byte range out of a cached full body without buffering the APK. */
function sliceBody(body, start, end) {
  const reader = body.getReader();
  let pos = 0;
  return new ReadableStream({
    async pull(c) {
      for (;;) {
        if (pos > end) { c.close(); return; }
        const { done, value } = await reader.read();
        if (done) { c.close(); return; }
        const v = value instanceof Uint8Array ? value : new Uint8Array(value);
        const from = Math.max(0, start - pos), to = Math.min(v.length, end - pos + 1);
        if (to > from) c.enqueue(v.slice(from, to));
        pos += v.length;
        if (pos > end) { c.close(); return; }
      }
    },
    cancel() { try { reader.cancel(); } catch (e) {} }
  });
}

async function latestTarget(env) {
  const D = await db(env);
  if (D) {
    const row = await first(D, `SELECT r.tag, a.name FROM releases r JOIN assets a ON a.tag=r.tag
       WHERE r.status='ready' ORDER BY r.published_at DESC, r.updated_at DESC LIMIT 1`);
    if (row && row.tag && row.name) return { tag: row.tag, name: row.name };
  }
  const cached = await kvGet(env, KV_MANIFEST_KEY);
  if (cached && cached.apk) {
    const m = String(cached.apk).match(/\/download\/([^/]+)\/([^/]+)$/);
    if (m) { try { return { tag: decodeURIComponent(m[1]), name: decodeURIComponent(m[2]) }; } catch (e) {} }
  }
  try {
    const [manifest, rel] = await Promise.all([remoteManifest(), githubRelease()]);
    const tag = tagOf(rel.tag || manifest.version);
    const name = rel.apkName || (manifest.apk || '').split('/').pop() || `yueshen-kernel-${tag}.apk`;
    return { tag, name };
  } catch (e) { return null; }
}

function errorText(msg, status) {
  return new Response(msg + '\n', { status, headers: {
    'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
  } });
}

async function download(request, pathname, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return errorText('Method Not Allowed', 405);
  let tag, name;
  if (pathname === '/download') {
    const t = await latestTarget(env);
    if (!t) return errorText('暂无可下载的安装包，请稍后再试。', 503);
    tag = t.tag; name = t.name;
  } else {
    const m = pathname.match(/^\/download\/([^/]+)\/([^/]+)$/);
    if (!m) return errorText('路径格式应为 /download/<tag>/<apk>', 400);
    try { tag = decodeURIComponent(m[1]); name = decodeURIComponent(m[2]); }
    catch (e) { return errorText('路径编码不合法', 400); }
  }
  if (!TAG_RE.test(tag) || !APK_NAME_RE.test(name) || !safeName(name)) return errorText('路径不合法', 400);

  /* 0. Cloudflare edge cache: zero KV reads, zero D1, zero GitHub, zero writes. */
  const cacheUrl = new URL(request.url).origin + `/download/${tag}/${name}`;
  const edge = await cacheGet(cacheUrl);
  if (edge && edge.body) {
    const size = Number(edge.headers.get('content-length') || 0);
    const range = size ? parseRange(request.headers.get('range'), size) : null;
    const h = new Headers(edge.headers);
    h.set('X-Cache', 'HIT');
    if (range) {
      h.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
      h.set('Content-Length', String(range.end - range.start + 1));
      return new Response(request.method === 'HEAD' ? null : sliceBody(edge.body, range.start, range.end),
        { status: 206, headers: h });
    }
    return new Response(request.method === 'HEAD' ? null : edge.body, { status: 200, headers: h });
  }

  /* 1. Local copy exists: serve it, never touch GitHub. */
  const meta = await apkMeta(env);
  if (meta && meta.complete && meta.tag === tag && meta.name === name && meta.size > 0) {
    const buf = await kvBytes(env, KV_APK_KEY);       // one KV read for the whole APK
    if (buf && buf.byteLength === meta.size) {
      const range = parseRange(request.headers.get('range'), meta.size);
      const h = apkHeaders(name, meta, range);
      const body = request.method === 'HEAD' ? null
        : (range ? cachedBody(buf, range.start, range.end) : new Uint8Array(buf));
      // Warm the edge/region cache on the way out: every later user costs 0 calls.
      if (!range && body) {
        h.set('Cache-Control', EDGE_TTL);
        h.set('X-Cached-By', 'edge-cdn');
        const [toUser, toEdge] = new Response(body).body.tee();
        const job = cachePut(cacheUrl, h, toEdge);
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
        return new Response(toUser, { status: 200, headers: h });
      }
      return new Response(body, { status: range ? 206 : 200, headers: h });
    }
  }

  /* 2. Cache miss: proxy upstream and save a copy at the same time. */
  const D = await db(env);
  let digest = '';
  if (D) {
    const a = await first(D, `SELECT a.sha256 FROM assets a JOIN releases r ON r.tag=a.tag
       WHERE r.status='ready' AND a.tag=? AND a.name=?`, tag, name);
    if (a && a.sha256) digest = a.sha256;
  }
  if (!digest) {
    const r = await kvGet(env, KV_RESOLVE_PREFIX + tag + ':' + name);
    if (r && r.sha256) digest = r.sha256;
  }

  const upstreamUrl = `${APK_DOWNLOAD_TPL}${tag}/${name}`;
  const candidates = [upstreamUrl, ...MIRRORS.map(m => m + upstreamUrl)];
  const upstreamHeaders = new Headers();
  for (const h of ['range', 'if-range', 'if-none-match']) {
    const v = request.headers.get(h);
    if (v) upstreamHeaders.set(h, v);
  }
  upstreamHeaders.set('User-Agent', 'YueShen-Update-Mirror/1.0');

  const win = await firstUsable(candidates,
    () => ({ method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers: upstreamHeaders, redirect: 'follow' }),
    r => r.ok || r.status === 304);
  if (!win) return errorText('安装包源暂不可用，请稍后重试（本站不会跳转到外部地址）。', 502);
  const i = win.i, upstream = win.r;
  {
    // A partial (206) response must not be cached as the whole APK.
    const canCache = request.method !== 'HEAD' && upstream.status === 200 && !!upstream.body;

    const out = new Headers();
    for (const h of ['content-length', 'content-range', 'etag', 'last-modified', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) out.set(h, v);
    }
    out.set('Content-Type', 'application/vnd.android.package-archive');
    out.set('Content-Disposition', `attachment; filename="${name}"`);
    out.set('X-Served-By', 'cloudflare-same-origin-stream');
    out.set('X-Cache', 'MISS');
    out.set('X-Upstream', i === 0 ? 'github' : 'cn-mirror-' + i);
    if (digest) out.set('X-Content-Sha256', digest);

    // Only a complete 200 GET may be cached; 206 / HEAD / 304 stay no-store.
    const cacheable = canCache && out.has('content-length');
    out.set('Cache-Control', cacheable ? EDGE_TTL : 'private, no-store');
    if (cacheable) out.set('X-Cached-By', 'edge-cdn');

    let body = request.method === 'HEAD' || upstream.status === 304 ? null : upstream.body;
    if (canCache) {
      const [toUser, toStore] = body.tee();
      body = toUser;
      const [toKv, toEdge] = toStore.tee();
      const jobs = [cacheUpstreamBody(env, tag, name, toKv, digest, upstreamUrl)
        .then(m => m ? 'saved' : 'failed')];
      if (cacheable) {
        const h = apkHeaders(name, { size: Number(out.get('content-length')), sha256: digest }, null);
        h.set('Cache-Control', EDGE_TTL);
        h.set('X-Cached-By', 'edge-cdn');
        jobs.push(cachePut(cacheUrl, h, toEdge));
      }
      const job = Promise.all(jobs);
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
      else job.catch(() => {});
    }
    return new Response(body, { status: upstream.status, headers: out });
  }
}

/* ---------------- /api/probe : test every source ---------------- */

async function probe(origin) {
  const targets = [
    { name: 'GitHub raw manifest', url: RAW_JSON },
    { name: 'GitHub Releases API', url: GH_API },
    ...(origin ? [{ name: 'This site manifest', url: `${origin}/update.json` }] : []),
    ...MIRRORS.map((m, i) => ({ name: `CN mirror ${i + 1} - ${new URL(m).hostname}`, url: m + RAW_JSON }))
  ];
  const t0 = Date.now();
  const tried = await Promise.all(targets.map(async t => {
    const s = Date.now();
    try {
      const r = await fetch(t.url, { method: 'GET', headers: { 'User-Agent': 'YueShen-Update-Mirror/1.0' }, signal: AbortSignal.timeout(6000) });
      const txt = await r.text();
      let ok = r.ok;
      if (t.url === RAW_JSON || t.name === 'This site manifest' || t.name.startsWith('CN mirror')) {
        try { ok = ok && !!JSON.parse(txt).version; } catch (e) { ok = false; }
      }
      return { source: t.name, ok, latencyMs: Date.now() - s, status: r.status };
    } catch (e) {
      return { source: t.name, ok: false, latencyMs: Date.now() - s, error: String(e && e.name || '') + ':' + String(e && e.message || e) };
    }
  }));
  const usable = tried.filter(x => x.ok).sort((a, b) => a.latencyMs - b.latencyMs);
  if (usable[0]) usable[0].fastest = true;
  return { ok: tried.some(x => x.ok), tried, totalCount: tried.length, availableCount: usable.length,
    fastest: usable[0] ? usable[0].source : '', totalMs: Date.now() - t0, checkedAt: new Date().toISOString() };
}

/* ---------------- entry point ---------------- */

export async function onRequest(ctx) {
  const { request, env } = ctx;
  const url = new URL(request.url);
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const origin = url.origin;
  try {
    // Console page: 404 without the key, the public site never links to it.
    if (CONSOLE_PATHS.includes(p)) {
      if (!consoleAllowed(request, env)) return notFound();
      if (p === '/console.html') return ctx.next();
      return new Response(null, { status: 302, headers: {
        Location: '/console.html?k=' + encodeURIComponent(consoleKey(request)), 'Cache-Control': 'no-store' } });
    }
    // Status and probe endpoints are operations views, gated the same way.
    if ((p === '/api/status' || p === '/api/probe') && !consoleAllowed(request, env)) return notFound();
    // Sync: verify only when a key is configured, so Cron Worker / CI still work.
    if (p === '/api/sync' && env.CONSOLE_KEY && !consoleAllowed(request, env)) return notFound();

    if (p === '/update.json') {
      const res = await manifestResponse(request, env, origin);
      // Query-triggered auto check: poll GitHub, record the upstream link, and
      // pre-cache the APK so later users are served from this site.
      if (typeof ctx.waitUntil === 'function') ctx.waitUntil(autoCheckOnQuery(env, origin));
      else autoCheckOnQuery(env, origin).catch(() => {});
      return res;
    }
    if (p === '/api/status') return json(await status(env, origin), { 'Cache-Control': 'no-store' });
    if (p === '/api/sync') return json(await sync(env, origin), { 'Cache-Control': 'no-store' });
    if (p === '/api/probe') return json(await probe(origin), { 'Cache-Control': 'no-store' });
    if (p === '/download' || p.startsWith('/download/')) return await download(request, p, env, ctx);
    return ctx.next();   // everything else is a Pages static asset
  } catch (e) {
    return json({ ok: false, error: String(e && e.message || e), path: p }, { 'Cache-Control': 'no-store' }, 500);
  }
}
