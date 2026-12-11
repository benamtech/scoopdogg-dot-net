/**
 * Where a booking came from, in the shape Stripe metadata takes and the shape GA4 accepts.
 *
 * Pure and browser-free: the server writes these onto every Checkout (server/lib/booking.ts,
 * quotes.ts, invites.ts) and tests/attribution.test.ts checks them without a database or a
 * Stripe client. The webhook reads them back to send GA4 a purchase.
 */

/**
 * GA4's client id is `<random>.<timestamp>`: two runs of decimal digits, no dots, no prefix.
 * `GA1.1.x.y` is the cookie's other halves and a path is not an id at all; both become null
 * rather than a metadata value nobody can use.
 */
export function gaClientId(raw: unknown): string | null {
  const v = typeof raw === 'string' ? raw.trim() : '';
  return /^\d{1,20}\.\d{1,20}$/.test(v) ? v : null;
}

/** A GA4 session id is one run of digits, from the `_ga_<container>` cookie. */
export function gaSessionId(raw: unknown): string | null {
  const v = typeof raw === 'string' ? raw.trim() : '';
  return /^\d{1,20}$/.test(v) ? v : null;
}

/**
 * The attribution fields that ride on every Checkout's metadata, so the webhook can tell where
 * a booking came from without reading the browser again.
 *
 * ONLY NON-EMPTY STRINGS. Stripe drops an empty value and a key with no value is a key nobody
 * can read; null and '' therefore mean "not known" and are omitted, not stored as "null".
 * Values are clipped to Stripe's 500-character limit and trimmed.
 */
export function attributionMetadata(a: {
  source?: string | null;
  entry?: string | null;
  area_slug?: string | null;
  ga_client_id?: string | null;
  ga_session_id?: string | null;
}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ['source', 'entry', 'area_slug', 'ga_client_id', 'ga_session_id'] as const) {
    const raw = a[key];
    const v = typeof raw === 'string' ? raw.trim().slice(0, 500) : '';
    if (v) out[key] = v;
  }
  return out;
}
