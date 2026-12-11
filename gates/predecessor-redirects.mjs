/**
 * Every URL the old site published still resolves, and a redirect never throws away the city.
 *
 *   node gates/predecessor-redirects.mjs
 *
 * R8. `gates/predecessor-routes.json` is the Bolt site's own route table and sitemap, generated
 * from its source at 91cf745. Those URLs are what Google, Ahrefs and every inbound link still
 * hold. A migration does not get to decide they stop existing; it only gets to decide where they
 * go. So this gate reads the predecessor table, resolves each path through `vercel.json`'s
 * redirect rules exactly as Vercel would, and requires two things of the answer.
 *
 * WHAT WAS MEASURED, 2026-09-22, on production:
 *
 *   71 of the old sitemap's URLs — every /areas/<city>/<service> page — returned 308 to
 *   /services/<service>. The status was right and the destination was wrong. "weekly pooper
 *   scooper service in Agoura Hills" landed on a page that never says Agoura Hills. The one
 *   signal the URL carried, the only one those 71 pages had that /services/<service> does not,
 *   was discarded on the way.
 *
 *   That is not a small loss. In the largest published study of local rankings (3,269 businesses
 *   across four sectors) proximity decides 55% of positions 1-21 and 36% of the top ten. The
 *   locality-bearing page on this site is /areas/<city>: it carries the city name, five to seven
 *   named neighborhoods, the route days, local context and city FAQs, and it links all eleven
 *   services and /book. Sending the old URL there keeps the locality and costs one click.
 *
 * WHY NOT REBUILD THE 176 PAGES INSTEAD. Because we would have to invent them. A real
 * city x service page needs something true about that service in that city, and nothing on
 * disk knows it — `gates/city-pages.mjs` already requires 20% of a city page's shingles to
 * appear on no other city page, and 176 pages generated from one template would fail it, as
 * they should. R8 A1: doorway abuse is defined by funnelling, not by volume. A page family
 * nobody can write honestly is a page family that should be a redirect.
 *
 * WHAT WAS MEASURED, 2026-12-11, in Search Console (page export,
 * data/baseline/gsc_page.jsonl in the 2026-12-11 SCOOPDOGG-SEARCH plan folder):
 *
 *   Four old-site URLs still collect impressions and were 404ing: /menu 4,204 impressions,
 *   /weekly-service-pricing 612, /terms-and-conditions 257 and /home 56 — 5,129 impressions and
 *   17 clicks in the window. They are absent from the predecessor route table because the Bolt
 *   SPA never listed them, so checks 1 and 2 could not see them. `gates/legacy-redirects.json`
 *   names them by hand and check 3 holds them to the same standard.
 *
 * THREE CHECKS:
 *
 *   1. RESOLVES. Every predecessor path, after redirects, names a page that exists in dist/.
 *   2. KEEPS THE CITY. A source containing /areas/<city>/ must resolve to a destination that
 *      still contains <city>. This is the check that was missing, and the one that fired.
 *   3. ONE HOP. Every source in gates/legacy-redirects.json has a permanent rule to exactly the
 *      recorded destination, and resolving the source lands there in exactly one hop. One hop
 *      because each of these four URLs has one honest target: a chain means the first rule sends
 *      the visitor somewhere we did not record, and every extra hop is a round trip Googlebot
 *      charges against crawl budget before it reaches the page.
 *
 * NEGATIVE CONTROLS: a planted rule pointing at a page that does not exist must trip check 1, a
 * planted rule that drops the city must trip check 2, the pattern compiler must be shown to
 * match something, and a planted two-hop chain must trip check 3 — with the one-hop detector
 * first shown to accept the real rule, so the control proves the detector runs rather than
 * skipping. A compiler or detector that matched nothing would pass every check in silence.
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const DIST = 'dist';
let pass = 0, fail = 0;
const ok = (n, m = '') => { console.log(`  ok    ${n}${m ? ' — ' + m : ''}`); pass++; };
const no = (n, m) => { console.log(`  FAIL  ${n} — ${m}`); fail++; };

/**
 * Compile one Vercel `source` into a matcher. Vercel's syntax here is `:name`, `:name(regex)`
 * and `:name*`; the site uses the first two plus `/:path*`. Anything this does not understand
 * becomes a rule that matches nothing, and the negative control below is what stops that being
 * a silent pass.
 */
function compile(source) {
  const names = [];
  let re = '';
  const parts = source.split(/(:[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\*?)/g);
  for (const part of parts) {
    if (!part) continue;
    const m = /^:([A-Za-z_][A-Za-z0-9_]*)(\(([^)]*)\))?(\*)?$/.exec(part);
    if (!m) { re += part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue; }
    names.push(m[1]);
    re += m[4] ? '(.*)' : `(${m[3] ?? '[^/]+'})`;
  }
  return { re: new RegExp(`^${re}$`), names };
}

/**
 * Resolve a path through an ordered rule list, following at most `hops` redirects, and report
 * how many it actually took. `hops` is what check 3 watches: a destination reached in two moves
 * means the first move sent the visitor somewhere the manifest did not record.
 */
function resolveWithHops(p, rules, hops = 5) {
  let used = 0;
  for (let i = 0; i < hops; i++) {
    let moved = false;
    for (const r of rules) {
      if (r.has) continue;                       // host-conditional rules (www -> apex) are not path rules
      const { re, names } = compile(r.source);
      const m = re.exec(p);
      if (!m) continue;
      let dest = r.destination;
      names.forEach((n, k) => { dest = dest.replaceAll(`:${n}*`, m[k + 1] ?? '').replaceAll(`:${n}`, m[k + 1] ?? ''); });
      p = dest; moved = true; used++; break;
    }
    if (!moved) break;
  }
  return { dest: p, hops: used };
}

/** The destination only; checks 1 and 2 do not care how many hops it took. */
function resolve(p, rules, hops = 5) {
  return resolveWithHops(p, rules, hops).dest;
}

/** Does this manifest entry reach its recorded destination in exactly one hop? */
function landsInOneHop(entry, ruleList) {
  const { dest, hops } = resolveWithHops(entry.source, ruleList);
  return dest === entry.destination && hops === 1;
}

/** Does this path name a page in dist/? cleanUrls is on, so /a/b is dist/a/b/index.html. */
function exists(p) {
  const clean = p.split('#')[0].split('?')[0].replace(/^\//, '').replace(/\/$/, '');
  if (!clean) return existsSync(path.join(DIST, 'index.html'));
  return existsSync(path.join(DIST, clean, 'index.html'))
      || existsSync(path.join(DIST, `${clean}.html`))
      || existsSync(path.join(DIST, clean));
}

const vercel = JSON.parse(readFileSync('vercel.json', 'utf8'));
const rules = vercel.redirects ?? [];
const pre = JSON.parse(readFileSync('gates/predecessor-routes.json', 'utf8'));
const legacy = JSON.parse(readFileSync('gates/legacy-redirects.json', 'utf8'));

// Admin routes are deliberately not public pages; the predecessor table lists them because the
// old SPA routed them client-side. They are excluded by name rather than by pattern so that a
// new /admin route cannot quietly join the exclusion.
const SKIP = new Set(['/admin', '/admin/leads', '/admin/login', '/admin/messages']);

const paths = [...pre.staticRoutes, ...pre.sitemapPaths, ...pre.redirectSources]
  .filter((p) => !SKIP.has(p));

// ---- 1. every predecessor URL resolves to something that exists ---------------------------
{
  const dead = [];
  for (const p of new Set(paths)) {
    const dest = resolve(p, rules);
    if (!exists(dest)) dead.push(`${p} -> ${dest}`);
  }
  dead.length ? no('every predecessor URL resolves to a page that exists',
                   `${dead.length} do not: ${dead.slice(0, 3).join('; ')}`)
              : ok('every predecessor URL resolves to a page that exists', `${new Set(paths).size} checked`);
}

// ---- 2. a redirect never throws away the city ---------------------------------------------
{
  const lost = [];
  let withCity = 0;
  for (const p of new Set(paths)) {
    const m = /^\/areas\/([a-z0-9-]+)\//.exec(p);
    if (!m) continue;
    withCity++;
    const dest = resolve(p, rules);
    if (!dest.includes(m[1])) lost.push(`${p} -> ${dest}`);
  }
  if (!withCity) no('a redirect keeps the city', 'no /areas/<city>/... paths found — the check ran on nothing');
  else lost.length ? no('a redirect keeps the city', `${lost.length} of ${withCity} lose it: ${lost.slice(0, 3).join('; ')}`)
                   : ok('a redirect keeps the city', `${withCity} city URLs, all land on their own city page`);
}

// ---- 3. every legacy URL lands on its recorded destination in one hop ---------------------
{
  const entries = legacy.redirects ?? [];
  const bad = [];
  for (const e of entries) {
    // The rule must exist, be permanent, and name the recorded destination. `resolveWithHops`
    // below then proves it is the rule that actually wins at request time.
    const rule = rules.find((r) => !r.has && r.permanent === true
      && r.destination === e.destination
      && compile(r.source).re.test(e.source));
    if (!rule) bad.push(`${e.source} has no permanent rule to ${e.destination}`);
    else if (!landsInOneHop(e, rules)) {
      const { dest, hops } = resolveWithHops(e.source, rules);
      bad.push(`${e.source} -> ${dest} in ${hops} hops, expected ${e.destination} in 1`);
    } else if (!exists(e.destination)) bad.push(`${e.source} -> ${e.destination} is not in dist`);
  }
  if (!entries.length) no('every legacy URL redirects in one hop', 'the manifest is empty — the check ran on nothing');
  else bad.length ? no('every legacy URL redirects in one hop', `${bad.length} of ${entries.length}: ${bad.slice(0, 3).join('; ')}`)
                  : ok('every legacy URL redirects in one hop', `${entries.length} URLs, each one hop to a page that exists`);
}

// ---- negative controls ---------------------------------------------------------------------
{
  const cityRule = rules.find((r) => /\/areas\/:city/.test(r.source) && /:service/.test(r.source));
  if (!cityRule) no('negative control: the city x service rule is present to test', 'rule not found in vercel.json');
  else {
    const one = '/areas/agoura-hills/weekly-pooper-scooper-service';

    // (a) the compiler matches the real rule at all. Without this every check above passes by
    //     matching nothing and falling through to the unchanged path.
    compile(cityRule.source).re.test(one)
      ? ok('negative control: the pattern compiler matches the real rule')
      : no('negative control: the pattern compiler matches the real rule', 'DETECTOR BLIND');

    // (b) the destination this gate exists to reject.
    const dropped = [{ ...cityRule, destination: '/services/:service' }];
    resolve(one, dropped).includes('agoura-hills')
      ? no('negative control: a destination that drops the city is caught', 'DETECTOR BLIND')
      : ok('negative control: a destination that drops the city is caught', '/services/:service would fail check 2');

    // (c) a destination that does not exist in dist.
    const nowhere = [{ ...cityRule, destination: '/areas/:city/nothing-here' }];
    exists(resolve(one, nowhere))
      ? no('negative control: a destination missing from dist is caught', 'DETECTOR BLIND')
      : ok('negative control: a destination missing from dist is caught');
  }
}

// ---- negative controls for check 3 ---------------------------------------------------------
{
  const menu = (legacy.redirects ?? []).find((e) => e.source === '/menu');
  const home = (legacy.redirects ?? []).find((e) => e.source === '/home');
  if (!menu || !home) no('negative control: the one-hop detector accepts the real rule', 'manifest has no /menu or /home entry');
  else {
    // (a) the detector says yes to a real entry. Without this the chain below would pass whether
    //     or not the detector ever ran.
    landsInOneHop(menu, rules)
      ? ok('negative control: the one-hop detector accepts the real rule', '/menu -> / in 1 hop')
      : no('negative control: the one-hop detector accepts the real rule', 'DETECTOR BLIND — /menu does not land in one hop');

    // (b) the failure check 3 exists to catch: source -> a URL that is itself a redirect. Both
    //     destinations are correct, so only the hop count can reject it.
    const chained = [
      { source: '/menu', destination: '/home', permanent: true },
      { source: '/home', destination: '/', permanent: true },
    ];
    landsInOneHop(menu, chained)
      ? no('negative control: a two-hop chain is caught', 'DETECTOR BLIND — /menu -> /home -> / passed')
      : ok('negative control: a two-hop chain is caught', '/menu -> /home -> / fails on 2 hops');
  }
}

console.log(fail ? `FAIL ${fail} of ${pass + fail}` : `PASS ${pass}/${pass}`);
process.exit(fail ? 1 : 0);
