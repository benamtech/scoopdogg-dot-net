/**
 * Render every page through the BUILT server and write the HTML into dist/, for the gates.
 *
 *   node scripts/render-pages.mjs          (npm run build runs it after `astro build`)
 *
 * WHY. Since 2026-09-29 no page is prerendered: each renders on demand from the live rows
 * (src/middleware.ts), so an owner's edit is live with no rebuild. That left the gates that read
 * built HTML (build-gates, question-pages, orphan-pages, city-pages, no-price-in-prose, ...) with
 * nothing to read. This serves the function Vercel will run — .vercel/output/functions/_render.func,
 * the same bundle, the same middleware, the same database read — on a local port, asks it for every
 * page, and writes each response where the static build used to put it:
 *
 *   /             -> dist/index.html          /questions/x.md -> dist/questions/x.md
 *   /about        -> dist/about/index.html    /llms.txt       -> dist/llms.txt
 *   (the 404 page) -> dist/404.html           /sitemap-*.xml  -> dist/sitemap-*.xml
 *   dist/client/*  -> dist/*  (the static files, so dist/ is the whole site as served)
 *
 * So a gate reads what a visitor would receive, not a second rendering path. The list of pages is
 * every page file in src/pages plus every URL the live sitemap names, so a service or question the
 * rows add is rendered and gated without anyone listing it.
 *
 * A PAGE THAT DOES NOT ANSWER 200 STOPS THE BUILD. A gate reading a half-rendered dist/ would pass
 * on the pages that exist and never see the one that failed. One exception: a page in SWITCHABLE that a
 * setting has switched off answers 301 and is left out of the sitemap; it is skipped, not failed.
 */
import http from 'node:http';
import { mkdirSync, writeFileSync, readdirSync, statSync, existsSync, rmSync, cpSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnv } from './_env.mjs';

loadEnv();
const FUNC = path.resolve('.vercel/output/functions/_render.func/dist/server/entry.mjs');
if (!existsSync(FUNC)) { console.error('[render] no built function — run `astro build` first'); process.exit(1); }
const OUT = path.resolve('dist');

const { default: handler } = await import(pathToFileURL(FUNC).href);
const server = http.createServer((req, res) => {
  // A render that throws is a FAILED page with its route named, not a reset socket and a stack
  // trace from fetch with no route in it.
  Promise.resolve(handler(req, res)).catch((e) => {
    console.error(`  FAIL  ${req.url} threw: ${e?.stack?.split('\n').slice(0, 3).join(' | ') ?? e}`);
    if (!res.headersSent) { res.statusCode = 500; res.end('render threw'); } else res.destroy();
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// Page files, as routes. Dynamic ones ([slug]) come from the sitemap instead.
const walk = (d) => readdirSync(d).flatMap((f) => { const p = path.join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
// Page files as routes. A rest parameter (`quote/[...token]`) is rendered at its base (/quote); an
// admin detail screen (`admin/leads/[id]`) at a placeholder id, because the screen reads its id in
// the browser and the server HTML is the same shell for every id. Other dynamic pages
// (services, areas, questions, resources) come from the sitemap, which lists the real ones.
const fileRoutes = walk('src/pages')
  .filter((f) => f.endsWith('.astro'))
  .map((f) => '/' + path.relative('src/pages', f).replace(/\\/g, '/').replace(/\.astro$/, '').replace(/(^|\/)index$/, ''))
  .map((r) => r.replace(/\/\[\.\.\.[^\]]+\]$/, '').replace(/^(\/admin\/.*)\[[^\]]+\]$/, '$1example'))
  .filter((r) => !r.includes('['))
  .map((r) => (r === '/' || r === '' ? '/' : r.replace(/\/$/, '')))
  .filter((r) => r !== '/404');

let failed = 0;
const get = async (route) => {
  try {
    const r = await fetch(base + route, { redirect: 'manual' });
    return { status: r.status, body: await r.text() };
  } catch (e) { return { status: `no answer (${e.cause?.code ?? e.message})`, body: '' }; }
};
const write = (file, body) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, body); };

// Clear what an earlier render left, so a page the rows no longer have cannot linger on disk.
for (const f of existsSync(OUT) ? readdirSync(OUT) : []) {
  if (f !== 'client' && f !== 'server') rmSync(path.join(OUT, f), { recursive: true, force: true });
}

// The static files (public/ and the bundled _astro/ assets) sit in dist/client since the adapter
// arrived. Mirror them into dist/ so dist/ is the whole site as the CDN serves it — pages and the
// files they link — which is what every gate that resolves a link or an image expects.
cpSync(path.join(OUT, 'client'), OUT, { recursive: true });

const sitemap = await get('/sitemap-0.xml');
if (sitemap.status !== 200) { console.error(`[render] /sitemap-0.xml answered ${sitemap.status}`); process.exit(1); }
const sitemapRoutes = [...sitemap.body.matchAll(/<loc>https?:\/\/[^/]+(\/[^<]*)<\/loc>/g)].map((m) => m[1] || '/');
const questionRoutes = sitemapRoutes.filter((r) => /^\/questions\/[^/]+$/.test(r));

const pages = [...new Set([...fileRoutes, ...sitemapRoutes])].sort();
const serviceRoutes = sitemapRoutes.filter((r) => /^\/services\/[^/]+$/.test(r));
const endpoints = ['/llms.txt', '/sitemap-index.xml', '/sitemap-0.xml', ...questionRoutes.map((r) => `${r}.md`), ...serviceRoutes.map((r) => `${r}.md`),
  '/okf/index.md', '/okf/business.md', '/okf/policies.md', '/okf/areas.md', '/okf/relations.md', '/okf/computations/price-a-booking.md', '/okf/catalog.json', '/okf/references/attest-price.mjs',
  ...serviceRoutes.map((r) => `/okf/services/${r.split('/').pop()}.md`)];

// Pages a setting can switch off; only these may answer a permanent redirect instead of 200 (and only when the sitemap
// leaves them out). Add a page here when it gets its own on/off setting.
const SWITCHABLE = new Set(['/gift']);
const queue = [...pages.map((p) => ['page', p]), ...endpoints.map((p) => ['file', p])];
const results = [];
// A few at a time: each render reads the database, and the pool is three connections.
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let job = queue.shift(); job; job = queue.shift()) {
    const [kind, route] = job;
    const r = await get(route);
    // A page switched off on purpose (the December gift once it closes) answers a permanent redirect and the
    // sitemap drops it. That is not a failure: skip it. Every page the sitemap lists must still answer 200.
    if ((r.status === 301 || r.status === 308) && kind === 'page' && SWITCHABLE.has(route) && !sitemapRoutes.includes(route)) {
      console.log(`  SKIP  ${route} answered ${r.status} and is not in the sitemap (switched off)`); continue;
    }
    if (r.status !== 200) { failed++; console.error(`  FAIL  ${route} answered ${r.status}`); continue; }
    const file = kind === 'file' ? path.join(OUT, route) : route === '/' ? path.join(OUT, 'index.html') : path.join(OUT, route, 'index.html');
    write(file, r.body);
    results.push(route);
  }
}));
// The 404 page, from a URL that cannot exist, and it must SAY 404.
const nf = await get(`/this-page-does-not-exist-${Date.now()}`);
if (nf.status !== 404) { failed++; console.error(`  FAIL  an unknown URL answered ${nf.status}, not 404`); }
else write(path.join(OUT, '404.html'), nf.body);

server.close();
console.log(`[render] ${results.length} routes rendered by the built function into dist/ (${pages.length} pages, ${endpoints.length} files)${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
