// YueShen Kernel - Cloudflare Pages Functions (catch-all route).
// Official rules applied:
//   - /functions lives at the Pages project root, not inside the static output dir.
//   - onRequest(context) must return a Response or Promise<Response>.
//   - File-based routing: [[path]].js matches any depth.
// Routes: /update.json /api/status /api/sync /download/<tag>/<apk> /api/probe
// Storage: R2 bucket bound as APK_BUCKET in wrangler.jsonc.
// Without an R2 binding the site degrades to realtime detection + 302 to GitHub.

const OWNER = 'Linyutian742';
const REPO = 'yueshen-app';
const BRANCH = 'main';
const RAW_JSON = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/update/update.json`;
const GH_API = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
const GH_RELEASES = `https://github.com/${OWNER}/${REPO}/releases`;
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
const STATE_KEY = 'state.json';
const MANIFEST_KEY = 'update.json';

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

async function sha256Hex(buf) {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function r2Get(env, key) {
  if (!env.APK_BUCKET) return null;
  try { return await env.APK_BUCKET.get(key); } catch (e) { return null; }
}
async function r2Json(env, key) {
  const o = await r2Get(env, key);
  if (!o) return null;
  try { return await o.json(); } catch (e) { return null; }
}

/* ---------------- read real state from GitHub ---------------- */

// Manifest in the repo (the APP's current update source).
async function remoteManifest() {
  const d = await getJson(RAW_JSON);
  if (!d.version) throw new Error('Repo manifest has no version');
  return d;
}

// Latest release asset (the real "is there an APK" check).
async function githubRelease() {
  const d = await getJson(GH_API);
  const assets = Array.isArray(d.assets) ? d.assets : [];
  const apk = assets.find(a => /\.apk$/i.test(a.name || ''));
  return {
    tag: d.tag_name || '',
    version: String(d.tag_name || '').replace(/^v/, ''),
    publishedAt: (d.published_at || '').slice(0, 10),
    apkName: apk ? apk.name : '',
    apkUrl: apk ? apk.browser_download_url : '',
    size: apk ? apk.size : 0,
    digest: apk ? (apk.digest || '') : '',
    notes: d.body || ''
  };
}

/** Rewrite the manifest so apk points at this site. */
function localize(manifest, origin, tag, apkName) {
  const d = JSON.parse(JSON.stringify(manifest));
  if (origin && apkName) {
    d.apk = `${origin}/download/${tagOf(tag || manifest.version)}/${apkName}`;
    d.cfBase = origin;
    d.mirrorOf = RAW_JSON;
  }
  d.servedBy = 'cloudflare-pages-functions';
  return d;
}

/* ---------------- /api/status ---------------- */

async function status(env, origin) {
  const checkedAt = new Date().toISOString();
  const out = { ok: true, checkedAt, repo: `${OWNER}/${REPO}`, branch: BRANCH, origin: origin || '', r2: !!env.APK_BUCKET };
  const tasks = [
    ['manifest', async () => { out.manifest = await remoteManifest(); }],
    ['release', async () => { out.release = await githubRelease(); }]
  ];
  const results = await Promise.allSettled(tasks.map(([, f]) => f()));
  results.forEach((r, i) => { if (r.status === 'rejected') out[tasks[i][0] + 'Error'] = String(r.reason && r.reason.message || r.reason); });

  out.state = await r2Json(env, STATE_KEY);
  const localObj = out.release && out.release.apkName && env.APK_BUCKET
    ? await r2Get(env, `releases/${tagOf(out.release.tag)}/${out.release.apkName}`) : null;

  const gv = (out.manifest && out.manifest.version) || (out.release && out.release.version) || '';
  const lv = out.state && out.state.version;
  out.githubVersion = gv;
  out.localVersion = lv || '';
  out.needSync = !!(gv && (!lv || cmp(gv, lv) > 0 || !localObj));
  out.hasLocalObject = !!localObj;
  out.localSize = localObj ? (localObj.size || 0) : 0;
  out.downloadUrl = origin ? `${origin}/download/${tagOf(gv)}/${(out.release && out.release.apkName) || ''}` : '';
  return out;
}

/* ---------------- /api/sync : pull and save on update ---------------- */

async function sync(env, origin) {
  const t0 = Date.now();
  const log = [];
  const say = m => log.push(m);
  if (!env.APK_BUCKET) {
    return { ok: false, changed: false, needBinding: true,
      log: ['未绑定 R2 桶（APK_BUCKET）：只能实时检测，无法拉取保存。请在 Pages 项目里绑定（见部署说明）。'],
      checkedAt: new Date().toISOString() };
  }

  let manifest, release;
  try {
    [manifest, release] = await Promise.all([remoteManifest(), githubRelease()]);
    say(`读取仓库清单成功：v${manifest.version}（code ${manifest.versionCode || '-'}）`);
    say(`读取 GitHub Releases 成功：tag ${release.tag || '(none)'}，APK ${release.apkName || '(none)'}`);
  } catch (e) {
    return { ok: false, changed: false, log: [...log, '读取 GitHub 失败：' + String(e && e.message || e)], checkedAt: new Date().toISOString() };
  }

  const version = manifest.version || release.version;
  const tag = tagOf(release.tag || version);
  const apkName = release.apkName || (manifest.apk || '').split('/').pop() || `yueshen-kernel-${tag}.apk`;
  const apkUrl = release.apkUrl || manifest.apk || `${APK_DOWNLOAD_TPL}${tag}/${apkName}`;
  const key = `releases/${tag}/${apkName}`;
  const state = await r2Json(env, STATE_KEY);
  const existing = await r2Get(env, key);

  if (state && state.version === version && existing && state.key === key) {
    say(`已是最新：v${version} 已保存在 R2（${key}），无需重复拉取`);
    const m = await r2Json(env, MANIFEST_KEY);
    return { ok: true, changed: false, version, tag, key, size: existing.size || 0,
      sha256: state.sha256 || '', manifest: m, log, ms: Date.now() - t0, checkedAt: new Date().toISOString() };
  }

  say(`发现新版本 v${version}，开始从 GitHub 拉取 ${apkName} …`);
  let buf;
  try {
    const r = await fetch(apkUrl, {
      headers: { 'User-Agent': 'YueShen-Update-Mirror/1.0' },
      signal: AbortSignal.timeout(120000)
    });
    if (!r.ok) throw new Error(`下载返回 HTTP ${r.status}`);
    buf = await r.arrayBuffer();
    if (!buf.byteLength) throw new Error('下载内容为空');
    say(`下载完成：${buf.byteLength} 字节`);
  } catch (e) {
    return { ok: false, changed: false, version, tag,
      log: [...log, '拉取失败：' + String(e && e.message || e)], ms: Date.now() - t0, checkedAt: new Date().toISOString() };
  }

  const digest = await sha256Hex(buf);
  // If the manifest declares sha256, verify before saving (prevents tampering).
  if (manifest.sha256 && String(manifest.sha256).toLowerCase() !== digest) {
    return { ok: false, changed: false, version, tag,
      log: [...log, `SHA-256 不匹配，已阻止保存：期望 ${manifest.sha256}，实得 ${digest}`],
      ms: Date.now() - t0, checkedAt: new Date().toISOString() };
  }
  say(`SHA-256：${digest}`);

  await env.APK_BUCKET.put(key, buf, {
    httpMetadata: { contentType: 'application/vnd.android.package-archive', contentDisposition: `attachment; filename="${apkName}"` },
    customMetadata: { version, tag, source: apkUrl, sha256: digest }
  });
  say(`已保存到 R2：${key}`);

  const localized = localize(manifest, origin, tag, apkName);
  if (!localized.sha256) localized.sha256 = digest;   // fill in the real digest when blank
  localized.syncedAt = new Date().toISOString();
  await env.APK_BUCKET.put(MANIFEST_KEY, JSON.stringify(localized, null, 2) + '\n', {
    httpMetadata: { contentType: 'application/json; charset=utf-8' }
  });
  await env.APK_BUCKET.put(STATE_KEY, JSON.stringify({
    version, tag, key, apkName, size: buf.byteLength, sha256: digest,
    syncedAt: localized.syncedAt, source: apkUrl
  }, null, 2) + '\n', { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
  say('已更新 /update.json 与 state.json，APP 可从本站拉取');

  return { ok: true, changed: true, version, tag, key, size: buf.byteLength, sha256: digest,
    manifest: localized, log, ms: Date.now() - t0, checkedAt: new Date().toISOString() };
}

/* ---------------- /update.json : manifest for the APP ---------------- */

async function manifestResponse(env, origin) {
  const local = await r2Json(env, MANIFEST_KEY);
  if (local && local.version) {
    return json(local, { 'Cache-Control': 'public, max-age=60', 'X-Update-Source': 'r2-mirror', 'ETag': `"${local.version}-${local.syncedAt || ''}"` });
  }
  // No R2 yet: forward in realtime so this URL always works.
  try {
    const m = await remoteManifest();
    const rel = await githubRelease().catch(() => null);
    const d = localize(m, origin, rel && rel.tag, rel && rel.apkName);
    return json(d, { 'Cache-Control': 'public, max-age=60', 'X-Update-Source': 'github-raw-realtime' });
  } catch (e) {
    return json({ ok: false, error: String(e && e.message || e), source: RAW_JSON }, { 'Cache-Control': 'no-store' }, 502);
  }
}

/* ---------------- /download/<tag>/<apk> ---------------- */

async function download(pathname, env) {
  const m = pathname.match(/^\/download\/([^/]+)\/([^/]+)$/);
  if (!m) return new Response('路径格式应为 /download/<tag>/<apk>', { status: 400 });
  const tag = decodeURIComponent(m[1]), name = decodeURIComponent(m[2]);
  const obj = await r2Get(env, `releases/${tag}/${name}`);
  if (obj) {
    const h = new Headers();
    h.set('Content-Type', 'application/vnd.android.package-archive');
    h.set('Content-Disposition', `attachment; filename="${name}"`);
    h.set('Cache-Control', 'public, max-age=86400');
    h.set('X-Served-By', 'cloudflare-r2');
    if (obj.size) h.set('Content-Length', String(obj.size));
    return new Response(obj.body, { status: 200, headers: h });
  }
  // Not stored locally: fall back to the GitHub direct link, never a dead link.
  const fallback = `${APK_DOWNLOAD_TPL}${tag}/${name}`;
  return new Response(null, { status: 302, headers: { 'Location': fallback, 'Cache-Control': 'no-store', 'X-Fallback': 'github' } });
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

    if (p === '/update.json') return await manifestResponse(env, origin);
    if (p === '/api/status') return json(await status(env, origin), { 'Cache-Control': 'no-store' });
    if (p === '/api/sync') return json(await sync(env, origin), { 'Cache-Control': 'no-store' });
    if (p === '/api/probe') return json(await probe(origin), { 'Cache-Control': 'no-store' });
    if (p.startsWith('/download/')) return await download(p, env);
    return ctx.next();   // everything else is a Pages static asset
  } catch (e) {
    return json({ ok: false, error: String(e && e.message || e), path: p }, { 'Cache-Control': 'no-store' }, 500);
  }
}
