/**
 * /<key>.txt — the IndexNow key file (2026-12-11).
 *
 * IndexNow has no account and no OAuth: the only proof that the submitter owns the host is a
 * text file served at the root of that host whose name and contents are the key. Bing, Yandex
 * and Seznam fetch `https://scoopdogg.net/<key>.txt` after the first submission and compare it
 * with the `key` in the body; if it is missing or different, every URL for the host is rejected.
 *
 * THE KEY LIVES IN AN ENV VAR AND IS NEVER COMMITTED. It is a per-host secret only in the sense
 * that it must be ours to set: the file itself publishes it, which is the point. Keeping it out
 * of the repository means a fork or a leaked tree cannot claim the host, and rotating it is one
 * Vercel environment change plus one re-submission (scripts/indexnow.mjs sends keyLocation).
 *
 * A key is 8-128 characters of [A-Za-z0-9-] (IndexNow spec). Anything else is refused here as a
 * 404 rather than echoed: an invalid value in the env var should not become a page, and the
 * comparison with the requested segment means only the exact key path answers.
 */
import type { APIRoute } from 'astro';

// Dash last, so it is a literal in the character class.
const KEY = /^[A-Za-z0-9-]{8,128}$/;

const text = (body: string, status: number, cacheControl: string) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': cacheControl },
  });

export const GET: APIRoute = ({ params }) => {
  const key = process.env.INDEXNOW_KEY;
  // Missing, malformed and mismatched are the same answer: a crawler only needs to know the file
  // is not here, and distinguishing them would tell a scanner which half of the pair was wrong.
  if (!key || !KEY.test(key) || key !== params.key) return text('Not found', 404, 'no-store');
  // An hour is longer than a verification pass and short enough that a rotation takes effect the
  // same day without anyone purging a CDN cache by hand.
  return text(key, 200, 'public, max-age=3600');
};
