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

/**
 * True when a stored contact holds something to show as a phone number: not the `email:` key and
 * not the legacy `'not given'` placeholder. A number that is not ten digits is still shown as
 * plain text — an extension or a seven-digit local number is a number the owner can read — but
 * only `isDialable` earns a `tel:` or `sms:` link (b8-fix3 F25).
 */
export function showsPhone(phone: unknown): boolean {
  const raw = String(phone ?? '').trim();
  const lower = raw.toLowerCase();
  return raw !== '' && lower !== 'not given' && !lower.startsWith('email:');
}

/** The three fields that say who a job is for. */
export type CustomerIdentity = { name: unknown; phone: unknown; email: unknown };

/**
 * True when the typed contact is still the picked customer (b8-fix3 F23).
 *
 * Picking a customer is an explicit statement of who the job is for, and the lead's
 * `customer_id` makes the deposit Checkout reuse that person's Stripe customer and saved card.
 * Once the name or email no longer matches the record, the pick is stale: a stranger's job must
 * not land on it. The phone is compared only when the record has a dialable one — a record whose
 * phone is a placeholder or a truncated number is corrected by typing a real one for the same
 * name (b8-fix2 F20), and that is the same person.
 *
 * Dropping the id is safe when the contact still matches: the server resolves the customer by
 * the formatted phone, then the email, before it ever makes a new one.
 */
export function sameCustomerIdentity(record: CustomerIdentity, typed: CustomerIdentity): boolean {
  if (String(record.name ?? '').trim().toLowerCase() !== String(typed.name ?? '').trim().toLowerCase()) return false;
  // An email typed onto a record that has none fills it in; it does not make a different person (F29). Only a
  // different email than the one on file does.
  const emailOnFile = String(record.email ?? '').trim().toLowerCase();
  if (emailOnFile && emailOnFile !== String(typed.email ?? '').trim().toLowerCase()) return false;
  const onFile = isDialable(record.phone) ? phoneDigits(record.phone) : '';
  return onFile === '' || phoneDigits(typed.phone) === onFile;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a canonical uuid. Postgres casts a malformed one with a 500, so check before the query. */
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
