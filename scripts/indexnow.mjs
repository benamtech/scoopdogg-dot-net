/**
 * Submit the site's URLs to IndexNow (2026-12-11).
 *
 * IndexNow is a push protocol, not a crawler: you hand a search engine the URLs that changed and
 * it fetches them, instead of waiting for a sitemap pass. Bing, Yandex and Seznam consume the
 * shared `api.indexnow.org` endpoint (Bing passes the URLs on to its partners). Google does not.
 *
 * THE KEY FILE IS THE PROOF. `src/pages/[key].txt.ts` serves `/<key>.txt`, and the `key` and
 * `keyLocation` fields in this body are checked against that file before any URL is accepted.
 * The lead sets INDEXNOW_KEY in the Vercel environment (and locally, for a manual run); it is
 * never committed. `node scripts/indexnow.mjs --dry-run` shows what would be sent without one.
 *
 *   node scripts/indexnow.mjs --dry-run
 *   node scripts/indexnow.mjs                       # every URL in the live sitemap
 *   node scripts/indexnow.mjs --url /pricing --url https://scoopdogg.net/book
 *   node scripts/indexnow.mjs --sitemap https://scoopdogg.net/sitemap-0.xml
 *
 * Only Node built-ins (global fetch), so it runs from a fresh clone with no install.
 */

const ENDPOINT = 'https://api.indexnow.org/indexnow';
const DEFAULT_SITEMAP = 'https://scoopdogg.net/sitemap-0.xml';
const HOST = 'scoopdogg.net';
// IndexNow rejects a request carrying more than 10,000 URLs (spec, "Submit URLs").
const MAX_URLS_PER_POST = 10_000;

// 8-128 characters of [A-Za-z0-9-]. Dash last so it is a literal.
const KEY_PATTERN = /^[A-Za-z0-9-]{8,128}$/;

/** True when `key` is a value IndexNow will accept, and therefore one the key file can serve. */
export function validateKey(key) {
  return typeof key === 'string' && KEY_PATTERN.test(key);
}

/**
 * The page URLs in a sitemap document, in document order.
 *
 * Namespace-aware on purpose: `<loc>` normally sits in the default sitemap namespace, but some
 * generators prefix it (`<sm:loc>`), and the image/video/news extensions also define a `loc`
 * that points at a media file. Only the unprefixed and sitemap-prefixed forms are page URLs.
 *
 * Foreign hosts are dropped: an IndexNow key is scoped to one host, so a URL from another host
 * in the list fails the whole request. Whitespace around a URL (pretty-printed sitemaps wrap
 * the value) is trimmed, and the five XML entities are decoded.
 */
export function urlsFromSitemap(xml) {
  if (typeof xml !== 'string') return [];
  const out = [];
  const seen = new Set();
  const loc = /<(?:sm:|sitemap:)?loc\b[^>]*>([\s\S]*?)<\/(?:sm:|sitemap:)?loc>/g;
  for (const match of xml.matchAll(loc)) {
    let value = match[1].trim();
    if (value.startsWith('<![CDATA[') && value.endsWith(']]>')) value = value.slice(9, -3).trim();
    value = value
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"')
      .replaceAll('&apos;', "'")
      .replaceAll('&amp;', '&');
    let url;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    if (url.host !== HOST) continue;
    // A sitemap that lists the same page twice would submit it twice; keep the first.
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    out.push(url.href);
  }
  return out;
}

/** Split `items` into arrays of at most `size`, preserving order. */
export function chunk(items, size) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`chunk size must be a positive integer, got ${size}`);
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** A `--url` argument may be a path on this host; anything else must already be a URL. */
function toAbsoluteUrl(value) {
  const raw = value.startsWith('/') ? `https://${HOST}${value}` : value;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`not a URL or a path: ${value}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`not an http(s) URL: ${value}`);
  // The key is scoped to one host, and the body names that host; a URL from elsewhere makes the
  // whole submission fail, so it is refused here with the offending value named.
  if (url.host !== HOST) throw new Error(`URL is not on ${HOST}: ${value}`);
  return url.href;
}

/** Parse argv after the script name. Throws with a usage line on anything it does not know. */
export function parseArgs(argv) {
  const options = { dryRun: false, sitemap: DEFAULT_SITEMAP, urls: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--sitemap') {
      const value = argv[i + 1];
      if (!value) throw new Error('--sitemap needs a URL');
      options.sitemap = value;
      i += 1;
    } else if (arg === '--url') {
      const value = argv[i + 1];
      if (!value) throw new Error('--url needs a path or URL');
      options.urls.push(toAbsoluteUrl(value));
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function urlsFromLiveSitemap(sitemap) {
  const res = await fetch(sitemap, { headers: { accept: 'application/xml, text/xml;q=0.9, */*;q=0.1' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`sitemap ${sitemap} answered ${res.status}`);
  return urlsFromSitemap(await res.text());
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (e) {
    console.error(`[indexnow] ${e.message}`);
    console.error('usage: node scripts/indexnow.mjs [--dry-run] [--sitemap <url>] [--url <path-or-url>]...');
    return 1;
  }

  const key = process.env.INDEXNOW_KEY ?? '';
  // --url overrides the sitemap: it names exactly what changed, which is the normal manual run.
  let urls;
  try {
    urls = options.urls.length ? options.urls : await urlsFromLiveSitemap(options.sitemap);
  } catch (e) {
    console.error(`[indexnow] could not read the sitemap: ${e.message}`);
    return 1;
  }
  if (!urls.length) {
    console.error(`[indexnow] no URLs to submit (source: ${options.urls.length ? '--url' : options.sitemap})`);
    return 1;
  }

  // With no key set there is nothing to publish, so the dry run shows the shape rather than a
  // misleading `/.txt`. A real POST only happens below, after the key is known to be valid.
  const keyLocation = `https://${HOST}/${key || '<key>'}.txt`;
  const batches = chunk(urls, MAX_URLS_PER_POST);

  if (options.dryRun) {
    console.log(`[indexnow] host: ${HOST}`);
    // Presence, never the value: a dry run is also the check run before the lead sets the var.
    console.log(`[indexnow] INDEXNOW_KEY: ${key ? 'set' : 'MISSING'}${key && !validateKey(key) ? ' (invalid)' : ''}`);
    console.log(`[indexnow] keyLocation: ${keyLocation}`);
    console.log(`[indexnow] URLs: ${urls.length} in ${batches.length} request(s) of at most ${MAX_URLS_PER_POST}`);
    for (const url of urls.slice(0, 5)) console.log(`[indexnow]   ${url}`);
    console.log('[indexnow] body:');
    console.log(JSON.stringify({ host: HOST, key, keyLocation, urlList: batches[0] }, null, 2));
    return 0;
  }

  if (!key) {
    console.error('[indexnow] INDEXNOW_KEY is not set - the key file at /<key>.txt would not exist, so the submission would be rejected. Set it in the environment (the lead owns the value) or run --dry-run.');
    return 1;
  }
  if (!validateKey(key)) {
    console.error('[indexnow] INDEXNOW_KEY is not 8-128 characters of [A-Za-z0-9-] - IndexNow rejects the request and the key file route answers 404. Fix the value.');
    return 1;
  }

  for (const [index, urlList] of batches.entries()) {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host: HOST, key, keyLocation, urlList }),
      signal: AbortSignal.timeout(30_000),
    });
    console.log(`[indexnow] request ${index + 1}/${batches.length}: ${urlList.length} URLs -> ${res.status} ${res.statusText}`);
    if (!res.ok) {
      console.error(`[indexnow] submission failed with ${res.status}: ${(await res.text()).slice(0, 500)}`);
      return 1;
    }
  }
  console.log(`[indexnow] submitted ${urls.length} URLs`);
  return 0;
}

// Importing this module (tests/indexnow.test.ts) must not fetch or post anything.
if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main(process.argv.slice(2));
}
