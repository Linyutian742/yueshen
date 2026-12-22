// YueShen Kernel - scheduled sync trigger.
// Single job: call the mirror site's /api/sync on a cron.
// The real work (detect GitHub -> pull APK -> save to R2) is done by Pages Functions,
// so R2 is bound only once on the Pages project and this Worker needs no R2 binding.

export default {
  async scheduled(controller, env, ctx) {
    // Every 30 minutes; /api/sync skips downloading when already up to date.
    ctx.waitUntil(trigger(env));
  },

  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === '/sync') return await trigger(env, true);
    if (u.pathname === '/status') {
      return new Response(JSON.stringify({ ok: true, pagesBase: env.PAGES_BASE || '',
        crons: env.CRONS || '*/30 * * * *', syncKeyConfigured: !!env.SYNC_KEY,
        note: 'GET /sync triggers one sync manually' }, null, 2) + '\n',
        { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    }
    return new Response('YueShen Kernel scheduled sync trigger. /sync manual, /status config.\n', { status: 200 });
  }
};

async function trigger(env, verbose = false) {
  const base = (env.PAGES_BASE || '').replace(/\/+$/, '');
  if (!base) {
    const msg = 'PAGES_BASE is not set: add the mirror site URL to the vars block of wrangler.jsonc';
    console.log(msg);
    return verbose ? new Response(JSON.stringify({ ok: false, error: msg }, null, 2) + '\n',
      { status: 400, headers: { 'Content-Type': 'application/json; charset=utf-8' } }) : null;
  }
  const t0 = Date.now();
  try {
    const headers = { 'User-Agent': 'YueShen-Cron-Sync/1.0' };
    // When the Pages project uses CONSOLE_KEY, /api/sync needs the same key.
    if (env.SYNC_KEY) headers['X-YS-Console-Key'] = env.SYNC_KEY;
    const r = await fetch(`${base}/api/sync`, { headers, signal: AbortSignal.timeout(180000) });
    const txt = await r.text();
    let d;
    try { d = JSON.parse(txt); } catch (e) { d = { ok: false, raw: txt.slice(0, 300) }; }
    console.log(`[sync] ${r.status} changed=${d.changed} version=${d.version || ''} ${Date.now() - t0}ms`);
    if (d.log) d.log.forEach(l => console.log('  ' + l));
    return verbose ? new Response(JSON.stringify({ ...d, upstreamStatus: r.status, triggerMs: Date.now() - t0 }, null, 2) + '\n',
      { status: r.ok ? 200 : 502, headers: { 'Content-Type': 'application/json; charset=utf-8' } }) : null;
  } catch (e) {
    const msg = String(e && e.message || e);
    console.log('[sync] failed: ' + msg);
    return verbose ? new Response(JSON.stringify({ ok: false, error: msg, triggerMs: Date.now() - t0 }, null, 2) + '\n',
      { status: 502, headers: { 'Content-Type': 'application/json; charset=utf-8' } }) : null;
  }
}
