/**
 * Which host is allowed to be indexed.
 *
 * The preview deployment (scoopdoggpreview.amtechai.com) renders the same rows as production, so an
 * indexable preview competes with the real pages in search: same titles, same services, a different
 * domain. Only the apex is production; www, preview, localhost and Vercel preview URLs are not.
 *
 * This is a header rather than a meta tag because a tag lives in the HTML, and redirects and 404s
 * have no HTML to put it in. A header rides on every response the middleware sees.
 */

/** The production host. Exact match only: `www.`, subdomains and `scoopdogg.net.evil.com` all fail. */
const PRODUCTION_HOST = 'scoopdogg.net';

/** Lowercase and drop `:port` (and any trailing dot) so `ScoopDogg.NET:4321` is still the apex. */
function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  const colon = h.lastIndexOf(':');
  // A port is the only thing after a colon in a Host header; IPv6 literals never reach production.
  if (colon !== -1 && h.indexOf(']') < colon) h = h.slice(0, colon);
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

export function isIndexableHost(host: string | null | undefined): boolean {
  if (!host) return false;
  return normalizeHost(host) === PRODUCTION_HOST;
}

export function robotsHeaders(host: string | null | undefined): Record<string, string> {
  return isIndexableHost(host) ? {} : { 'X-Robots-Tag': 'noindex' };
}
