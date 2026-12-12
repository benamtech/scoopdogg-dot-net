/**
 * POST /api/gift — buy one month of weekly scooping for someone else.
 *
 * A single verb, because a gift is a single decision: package, giver, recipient, note, start
 * Monday, pay. The page validates the same fields for speed; this endpoint validates them again
 * because a browser can post the form without the page. The price is never in the request: the
 * server reads the package row (server/lib/gift.ts), so the amount Stripe is asked for cannot
 * differ from the amount the page showed.
 *
 * Errors are `{ error, field? }` and the field names match `src/shared/gift.ts`, so the page can
 * put the sentence next to the input that caused it. 400 is "the request is wrong"; 422 is "we
 * understood it and cannot serve this address"; 429/503 are the rate limiter; 500 is ours.
 *
 * NO STRIPE IMPORT. `chargeOnce()` in money.ts is the only door to a charge and the only place
 * this path names Stripe; this file only resolves which mode the site is in.
 */
import { sendJson, readJsonBody, safeError, type ApiRequest, type ApiResponse } from '../server/lib/http.js';
import { rateLimit, isOverLimit } from '../server/lib/admin-auth.js';
import { currentMode } from '../server/lib/stripe.js';
import { attributionMetadata, gaClientId, gaSessionId } from '../src/shared/attribution.js';
import { parseGiftInput } from '../src/shared/gift.js';
import { createGift } from '../server/lib/gift.js';

const baseUrl = (req: ApiRequest) => {
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || 'scoopdogg.net';
  const proto = (req.headers['x-forwarded-proto'] as string) || (host.startsWith('127.') || host.startsWith('localhost') ? 'http' : 'https');
  return `${proto}://${host}`;
};

/**
 * The window is judged on the business's calendar day, not the server's UTC day. At 5pm in
 * Ventura, UTC is already tomorrow, and a Monday the page offered as "seven days out" would be
 * six days out to `parseGiftInput` — a valid choice refused because of the clock. Noon UTC of
 * the Pacific date gives the pure validator an unambiguous date to count from.
 */
const nowPacific = () => new Date(
  `${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date())}T12:00:00Z`);

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  try {
    // Same budget as a booking checkout: a person may correct a typo, not walk the package list.
    await rateLimit(`gift:${ip}`, 12, 60 * 60);
  } catch (e) {
    if (isOverLimit(e)) return sendJson(res, 429, { error: 'Too many attempts. Please call us on (805) 869-8070.' });
    safeError('gift:ratelimit', e);
    return sendJson(res, 503, { error: 'We could not take that just now. Please call us on (805) 869-8070.' });
  }

  try {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      // Malformed JSON is the caller's mistake, not ours. A 500 here would page somebody.
      return sendJson(res, 400, { error: 'Please send a valid request.' });
    }
    const parsed = parseGiftInput(body, nowPacific());
    if (!parsed.ok) return sendJson(res, 400, { error: parsed.error, field: parsed.field });

    // Only a value that passes GA4's own shape reaches the metadata. attributionMetadata then
    // drops the nulls, so an absent or malformed cookie adds no key at all.
    const attribution = attributionMetadata({
      source: parsed.value.source,
      ga_client_id: gaClientId(parsed.value.ga_client_id),
      ga_session_id: gaSessionId(parsed.value.ga_session_id),
    });

    const result = await createGift(parsed.value, {
      base: baseUrl(req),
      mode: await currentMode(),
      attribution,
    });
    if (!result.ok) return sendJson(res, result.status ?? 422, { error: result.error, field: result.field });
    return sendJson(res, 200, { url: result.url });
  } catch (e) {
    safeError('gift', e);
    return sendJson(res, 500, { error: 'Something went wrong on our side. Please try again.' });
  }
}
