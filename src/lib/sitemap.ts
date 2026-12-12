/**
 * THE SITEMAP, FROM THE LIVE ROWS. A sitemap is the list of pages we ask to have indexed, so it
 * is built from the same rows that decide which pages exist: a service, area or question the
 * owner adds is listed on the next render, and one he retires stops being listed.
 *
 * It replaced @astrojs/sitemap (2026-09-29), which only sees pages that exist at build.
 *
 * PRIVATE PAGES ARE NEVER LISTED. /account, /invite, /book/complete and /quote serve
 * `noindex, nofollow`: a customer reaches /invite from a one-time token in an email and
 * /book/complete by redirect from Stripe, and neither is a page anybody should arrive at cold.
 * gates/orphan-pages.mjs declares the same set private. /admin is an application.
 *
 * `lastmod` IS EMITTED (2026-12-11), one per URL, from the row that decides the page: a service,
 * area or question is dated by its own updated_at, an article by its updatedDate, a static page by
 * the deploy date (src/lib/lastmod.ts explains the question-page rule). The old objection here was
 * that a stamp taken at render time changes on every render and tells crawlers everything changed
 * when nothing did; a row date does not, because it moves only when someone saves the row.
 * URLs are canonical: no trailing slash, the same form every page's <link rel="canonical"> uses.
 */
import { services, areas, setting } from './catalog';
import { questions } from './questions';
import { ARTICLES } from './articles';
import { SITE_URL } from './constants';
import { sitemapEntries, type SitemapEntry } from './lastmod';
import { giftSaleOpen } from '../shared/gift';

export const PRIVATE = ['/404', '/account', '/invite', '/book/complete', '/quote', '/gift/thanks'];

function entries(): SitemapEntry[] {
  // The gift page answers 301 once the switch is off or the date has passed. A sitemap that keeps
  // asking Google to index a redirect is the defect M5 names; the same window function decides.
  const giftOpen = giftSaleOpen({
    enabled: setting<unknown>('gift.enabled', null),
    endsOn: setting<unknown>('gift.ends_on', null),
    today: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date()),
  }).open;
  // Every top-level page file, so a page added to src/pages is listed without anyone remembering to.
  const files = Object.keys(import.meta.glob('../pages/**/*.astro'));
  const staticPaths = files
    .map((f) => f.replace(/^\.\.\/pages/, '').replace(/\.astro$/, '').replace(/\/index$/, '') || '/')
    .filter((p) => !p.includes('[') && !p.startsWith('/admin') && !PRIVATE.includes(p))
    .filter((p) => p !== '/gift' || giftOpen);
  return sitemapEntries({
    staticPaths,
    services,
    areas,
    questions: questions(),
    articles: ARTICLES,
  });
}

export function sitemapPaths(): string[] {
  return entries().map((e) => e.path);
}

export function sitemapXml(): string {
  const urls = entries()
    .map(({ path, lastmod }) => `<url><loc>${SITE_URL}${path === '/' ? '/' : path}</loc><lastmod>${lastmod}</lastmod></url>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
}
