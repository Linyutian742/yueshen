// YueShen Kernel - Cloudflare Pages Functions (catch-all route).
// Official rules applied:
//   - /functions lives at the Pages project root, not inside the static output dir.
//   - onRequest(context) must return a Response or Promise<Response>.
//   - File-based routing: [[path]].js matches any depth.
// Routes: /update.json /api/status /api/sync /download/<tag>/<apk> /api/probe
// Storage: D1 (metadata, binding DB) + Workers KV (small JSON cache, binding META_KV).
// APK bytes are NEVER copied into D1/KV: KV caps a value at 25 MiB and D1 a row
// at 2 MB. /download/ streams the GitHub Release asset through this site.
// Both bindings are OPTIONAL: without them the site degrades to realtime
// GitHub detection + 302 fallback, so deployment never fails on a missing ID.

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
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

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
  const done = o => Object.assign({ ok: true, changed: false, log,
    ms: Date.now() - t0, checkedAt: new Date().toISOString() }, o);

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
      const rel = await githubRelease().catch(() => null);
      doc = localize(m, origin, rel && rel.tag, rel && rel.apkName);
      source = 'github-raw-realtime';
    } catch (e) {
      return json({ ok: false, error: String(e && e.message || e), source: RAW_JSON },
        { 'Cache-Control': 'no-store' }, 502);
    }
  }
  const etag = `"${doc.version}-${String(doc.sha256 || '').slice(0, 16)}-${doc.publishedAt || ''}"`;
  const cache = 'public, max-age=0, s-maxage=60, must-revalidate';
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers: { 'ETag': etag, 'Cache-Control': cache, 'X-Update-Source': source } });
  }
  return json(doc, { 'Cache-Control': cache, 'X-Update-Source': source, 'ETag': etag });
}

/* ---------------- /download/<tag>/<apk> : stream from GitHub ---------------- */

async function download(request, pathname, env) {
  const m = pathname.match(/^\/download\/([^/]+)\/([^/]+)$/);
  if (!m) return new Response('路径格式应为 /download/<tag>/<apk>', { status: 400 });
  let tag, name;
  try { tag = decodeURIComponent(m[1]); name = decodeURIComponent(m[2]); }
  catch (e) { return new Response('路径编码不合法', { status: 400 }); }
  if (!TAG_RE.test(tag) || !safeName(name)) return new Response('路径不合法', { status: 400 });
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method Not Allowed', { status: 405 });

  const D = await db(env);
  let asset = null;
  if (D) {
    asset = await first(D, `SELECT a.name, a.size, a.sha256, a.upstream_url
      FROM assets a JOIN releases r ON r.tag=a.tag
     WHERE r.status='ready' AND a.tag=? AND a.name=?`, tag, name);
  }
  if (!asset) asset = await kvGet(env, KV_RESOLVE_PREFIX + tag + ':' + name);
  if (!asset || !asset.upstream_url) {
    // Not registered yet: keep the original contract, never a dead link.
    return new Response(null, { status: 302, headers: {
      'Location': `${APK_DOWNLOAD_TPL}${tag}/${name}`, 'Cache-Control': 'no-store', 'X-Fallback': 'github' } });
  }

  const upstreamHeaders = new Headers();
  for (const h of ['range', 'if-range', 'if-none-match']) {
    const v = request.headers.get(h);
    if (v) upstreamHeaders.set(h, v);
  }
  upstreamHeaders.set('User-Agent', 'YueShen-Update-Mirror/1.0');
  let upstream;
  try {
    upstream = await fetch(asset.upstream_url, {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: upstreamHeaders, redirect: 'follow', signal: AbortSignal.timeout(60000)
    });
  } catch (e) {
    return new Response(null, { status: 302, headers: {
      'Location': `${APK_DOWNLOAD_TPL}${tag}/${name}`, 'Cache-Control': 'no-store', 'X-Fallback': 'upstream-error' } });
  }
  if (!upstream.ok && upstream.status !== 304) {
    return new Response(null, { status: 302, headers: {
      'Location': `${APK_DOWNLOAD_TPL}${tag}/${name}`, 'Cache-Control': 'no-store', 'X-Fallback': 'upstream-' + upstream.status } });
  }

  const out = new Headers();
  for (const h of ['content-type', 'content-disposition', 'content-length',
                   'content-range', 'etag', 'last-modified', 'accept-ranges']) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  if (!out.has('content-type')) out.set('Content-Type', 'application/vnd.android.package-archive');
  if (!out.has('content-disposition')) out.set('Content-Disposition', `attachment; filename="${name}"`);
  out.set('Cache-Control', 'private, no-store');
  out.set('X-Served-By', 'cloudflare-d1-stream');
  if (asset.sha256) out.set('X-Content-Sha256', asset.sha256);
  return new Response(request.method === 'HEAD' || upstream.status === 304 ? null : upstream.body,
    { status: upstream.status, headers: out });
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

    if (p === '/update.json') return await manifestResponse(request, env, origin);
    if (p === '/api/status') return json(await status(env, origin), { 'Cache-Control': 'no-store' });
    if (p === '/api/sync') return json(await sync(env, origin), { 'Cache-Control': 'no-store' });
    if (p === '/api/probe') return json(await probe(origin), { 'Cache-Control': 'no-store' });
    if (p.startsWith('/download/')) return await download(request, p, env);
    return ctx.next();   // everything else is a Pages static asset
  } catch (e) {
    return json({ ok: false, error: String(e && e.message || e), path: p }, { 'Cache-Control': 'no-store' }, 500);
  }
}
