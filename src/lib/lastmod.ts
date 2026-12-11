/**
 * WHEN EACH SITEMAP URL LAST CHANGED, from the row that decides the page.
 *
 * The sitemap shipped with no `lastmod` because the only value available to it was a stamp taken
 * at render time, and a stamp that changes on every render tells a crawler every page changed when
 * nothing did (src/lib/sitemap.ts had that objection in its header until 2026-12-11). The honest
 * value was always sitting in the rows: `services.updated_at` and `service_areas.updated_at`,
 * written by the same admin save that changes the page. So the page is dated by its row, not by
 * the clock.
 *
 * STATIC PAGES HAVE NO ROW, so they get the deploy date. `__BUILD_DATE__` is injected by Vite
 * (astro.config.mjs) and is fixed for the life of a bundle; the `typeof` fallback exists so
 * `node --test tests/lastmod.test.ts` can import this module with no Vite and no build.
 *
 * QUESTION PAGES ARE BUILT FROM OTHER ROWS. A question's text quotes prices, packages and service
 * copy, and each fact it declares names the row it came from (`service:<slug>.what_includes`,
 * `area:<slug>.faqs`, ...). Its lastmod is the newest of those rows; a fact that names no dated
 * row leaves the page at the newest service/area date, which is the earliest a change could have
 * reached it.
 *
 * This module is node-testable on purpose: imports must stay `import type` only, so
 * `node --test` needs no bundler and no node_modules.
 */
declare const __BUILD_DATE__: string;

export const BUILD_DATE = typeof __BUILD_DATE__ === 'string' ? __BUILD_DATE__ : new Date().toISOString().slice(0, 10);

/** A Date or a date/datetime string -> its UTC day, or null when there is no usable date. */
export function isoDay(v: unknown): string | null {
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  }
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/** The newest of the given days, ignoring empty and unparseable ones. */
export function newestDay(days: (string | null | undefined)[]): string | null {
  const valid = days.map(isoDay).filter((d): d is string => d !== null);
  // YYYY-MM-DD sorts chronologically as a plain string, so no Date comparison is needed.
  return valid.length ? valid.sort()[valid.length - 1] : null;
}

/**
 * The date a question page is dated by: the newest service/area row its facts name, else the
 * newest service/area date on the site, else the fallback.
 */
export function questionDay(
  facts: { key: string }[],
  serviceDays: Map<string, string>,
  areaDays: Map<string, string>,
  fallback: string,
): string {
  const days: string[] = [];
  for (const { key } of facts) {
    // Keys are `<kind>:<slug>.<field>`. Slugs are lowercase-hyphen text and cannot hold a dot.
    const m = /^(service|area):([^.]+)\./.exec(key);
    if (!m) continue;
    const day = (m[1] === 'service' ? serviceDays : areaDays).get(m[2]);
    if (day) days.push(day);
  }
  return newestDay(days) ?? fallback;
}

export type SitemapEntry = { path: string; lastmod: string };

export type SitemapInput = {
  staticPaths: string[];
  services: { slug: string; updated_at?: string | null }[];
  areas: { slug: string; updated_at?: string | null }[];
  questions: { slug: string; facts: { key: string }[] }[];
  articles: { slug: string; updatedDate?: string | null }[];
  buildDate?: string;
};

/** Every sitemap URL with the day its own row last changed. Deduped by path, sorted by path. */
export function sitemapEntries(input: SitemapInput): SitemapEntry[] {
  const buildDay = isoDay(input.buildDate) ?? BUILD_DATE;
  const serviceDays = new Map<string, string>();
  const areaDays = new Map<string, string>();
  const byPath = new Map<string, string>();

  // A path can be both static and dynamic (a static page at a dynamic URL). The newer date wins:
  // a row edit that changes the page is a change the static file cannot undo.
  const put = (path: string, day: string) => {
    const prev = byPath.get(path);
    if (!prev || day > prev) byPath.set(path, day);
  };

  for (const p of input.staticPaths) put(p, buildDay);

  for (const s of input.services) {
    const day = isoDay(s.updated_at) ?? buildDay;
    serviceDays.set(s.slug, day);
    put(`/services/${s.slug}`, day);
  }
  for (const a of input.areas) {
    const day = isoDay(a.updated_at) ?? buildDay;
    areaDays.set(a.slug, day);
    put(`/areas/${a.slug}`, day);
  }

  const siteDay = newestDay([...serviceDays.values(), ...areaDays.values()]) ?? buildDay;
  for (const q of input.questions) {
    put(`/questions/${q.slug}`, questionDay(q.facts, serviceDays, areaDays, siteDay));
  }

  for (const a of input.articles) {
    put(`/resources/${a.slug}`, isoDay(a.updatedDate) ?? buildDay);
  }

  return [...byPath.entries()]
    .map(([path, lastmod]) => ({ path, lastmod }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
