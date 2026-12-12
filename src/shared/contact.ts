/**
 * How a phone number and a customer's contact identity are written, in one place.
 *
 * THE BUG THIS EXISTS FOR. Three screens stored the same phone three ways — booking and invites
 * as `(805) 555-0142`, "Charge for a job" as `8055550142` — and the customer lookup compares the
 * strings. Every typed charge for an existing customer made a second customer row, so the job
 * landed on a stranger with none of her history or Stripe customer. `customers.phone` is the
 * natural key in a phone-first business (migration 001), so it has to be written one way.
 *
 * AND A PLACEHOLDER IS NOT A KEY. A job closed by email only has no phone, and `customers.phone`
 * is NOT NULL with a unique index. Writing the same `'not given'` for every email-only customer
 * collided: Bob's quote hung off Alice's customer row. The key is the phone when there is one,
 * and otherwise the address itself — unique per person, never shared.
 *
 * Pure. No database, no network. Imported by the admin screens and the server, so the rule the
 * form enforces is the rule the server enforces.
 */

/** Digits only, with a leading country code 1 dropped. Anything else is returned as typed. */
export function phoneDigits(raw: unknown): string {
  const d = String(raw ?? '').replace(/\D/g, '');
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
}

/** `(805) 555-0142` for a ten-digit number; null for anything else. */
export function formatPhone(digits: string): string | null {
  return /^\d{10}$/.test(digits) ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : null;
}

/**
 * The value `customers.phone` holds for a contact: the formatted phone when there is one, else
 * `email:<lower-cased address>`. Empty only when the contact has neither, which every caller
 * refuses before this point.
 */
export function customerPhoneKey(phone: unknown, email: unknown): string {
  const formatted = formatPhone(phoneDigits(phone));
  if (formatted) return formatted;
  const address = String(email ?? '').trim().toLowerCase();
  return address ? `email:${address}` : '';
}

/**
 * True when a stored contact holds a number that can be dialled or texted. An email-only person
 * has `email:<address>` in `leads.phone` and `customers.phone`; a `tel:` or `sms:` link built from
 * that is a dead link, and a button that reads "Call email:alice@…" (b8-fix F19).
 */
export function isDialable(phone: unknown): boolean {
  const raw = String(phone ?? '').trim();
  return !raw.toLowerCase().startsWith('email:') && /^\d{10}$/.test(phoneDigits(raw));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a canonical uuid. Postgres casts a malformed one with a 500, so check before the query. */
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
