/**
 * The gift, as words and numbers the server can check without a database.
 *
 * A gift is one month (four weekly visits) of an existing scooping package at its published
 * `monthly_price_cents`. No discount, no new price: the package row is the price, and the amount
 * that reaches Stripe is read from it in server/lib/gift.ts. This module owns the sentences and
 * the date arithmetic only, so tests/gift.test.ts can run under `node --test` with no pool, no
 * Stripe client and no network.
 *
 * WHY THE START WEEK IS A MONDAY. The gift is a subscription-shaped row
 * (`frequency='weekly'`, `service_weekday=1`), and every weekly plan on this site is pinned to
 * one weekday. A date that is not a Monday would either be moved by the scheduler or generate
 * visits on a day the giver never chose, so it is refused here rather than silently corrected.
 *
 * THE 7-70 DAY WINDOW is the lead time Josue needs plus a generous "give it for a birthday"
 * horizon. Seven days is the first Monday that is a week out; seventy days is long enough for a
 * holiday gift and short enough that the published package price is still the price the giver
 * seen. Anything outside is a typo or a different offer, and the page can show the valid Mondays.
 */

/** The only service a gift may buy. A gift is scooping, not turf care or a one-time cleanup. */
export const GIFT_PACKAGE_SERVICE = 'weekly-pooper-scooper-service';

export type GiftField =
  | 'package_id' | 'giver_name' | 'giver_email' | 'recipient_name' | 'address' | 'city'
  | 'postal_code' | 'message' | 'start_week' | 'idempotency_key';

/** What a valid gift request looks like after trimming and normalising. */
export type GiftInput = {
  package_id: string;
  giver_name: string;
  giver_email: string;
  recipient_name: string;
  address: string;
  city: string;
  postal_code: string;
  /** Empty when the giver wrote nothing. The note is optional. */
  message: string;
  start_week: string;
  idempotency_key: string;
  /** Raw, already trimmed. api/gift.ts validates these with src/shared/attribution.ts. */
  ga_client_id: string;
  ga_session_id: string;
  source: string;
};

export type GiftParse =
  | { ok: true; value: GiftInput }
  | { ok: false; error: string; field: GiftField };

/**
 * Whitespace is collapsed, not merely trimmed. "  Jane   Doe " and "Jane Doe" are the same
 * person, and a name with a run of spaces in it is a paste, not a choice. Message text is
 * collapsed the same way: it is a short note read in a mail and on a receipt, not a letter.
 */
const text = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

const fail = (field: GiftField, error: string): GiftParse => ({ ok: false, error, field });

const MAX = {
  package_id: 60,
  name: 80,
  email: 254,
  address: 200,
  city: 80,
  message: 500,
  idempotency_key: 80,
} as const;

/**
 * A giver's address. One @, no spaces, a dot in the domain — the receipt and the "your gift was
 * opened" note have nowhere to go without a real mailbox, so a value that could not receive
 * mail is refused at the door rather than discovered by a bounced send later.
 */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The first Monday at least seven days from `now`, as YYYY-MM-DD.
 *
 * The page uses this as the default and as the floor for its picker. It never returns a Monday
 * that `parseGiftInput` would refuse for being too soon, which is what keeps the browser's
 * default from being a server error on submit.
 */
export function giftStartMonday(now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 7);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** The one line Stripe shows on Checkout. The short label is "2 dogs", from the package row. */
export function giftLabel(pkg: { short_label: string; name?: string }): string {
  return `A month of weekly poop scooping — ${pkg.short_label || pkg.name || 'your yard'}`;
}

/**
 * Validate a gift request. `now` is passed in so the window is testable and so the server can
 * judge it against one clock rather than the browser's.
 *
 * Unknown fields are ignored, not refused: a page may send its own extras (a honeypot, a
 * rendering hint) and the contract is the fields below, not the whole body.
 */
export function parseGiftInput(raw: Record<string, unknown> | null | undefined, now: Date = new Date()): GiftParse {
  const body = raw && typeof raw === 'object' ? raw : {};

  const packageId = text(body.package_id);
  if (!packageId || packageId.length > MAX.package_id) {
    return fail('package_id', 'Please choose the package you want to give.');
  }

  const giverName = text(body.giver_name);
  if (!giverName || giverName.length > MAX.name) {
    return fail('giver_name', 'Please enter your name, up to 80 characters.');
  }

  const giverEmail = text(body.giver_email).toLowerCase();
  if (giverEmail.length < 3 || giverEmail.length > MAX.email || !EMAIL.test(giverEmail)) {
    return fail('giver_email', 'Please enter a valid email address so we can send you the receipt.');
  }

  const recipientName = text(body.recipient_name);
  if (!recipientName || recipientName.length > MAX.name) {
    return fail('recipient_name', "Please enter the recipient's name, up to 80 characters.");
  }

  const address = text(body.address);
  if (address.length < 3 || address.length > MAX.address) {
    return fail('address', "Please enter the recipient's address.");
  }

  const city = text(body.city);
  if (!city || city.length > MAX.city) {
    return fail('city', "Please enter the recipient's city.");
  }

  const postalCode = text(body.postal_code);
  if (!/^\d{5}$/.test(postalCode)) {
    return fail('postal_code', 'Please enter a 5-digit ZIP code.');
  }

  const message = text(body.message);
  if (message.length > MAX.message) {
    return fail('message', `Please keep the note to ${MAX.message} characters or fewer.`);
  }

  const startWeek = text(body.start_week);
  if (!DATE.test(startWeek)) {
    return fail('start_week', 'Please pick the Monday the visits should start.');
  }
  const start = Date.parse(`${startWeek}T00:00:00Z`);
  if (Number.isNaN(start) || new Date(start).toISOString().slice(0, 10) !== startWeek) {
    return fail('start_week', 'That date does not exist. Please pick a Monday.');
  }
  if (new Date(start).getUTCDay() !== 1) {
    return fail('start_week', 'Gift visits start on a Monday. Please pick a Monday.');
  }
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const daysOut = Math.round((start - today.getTime()) / 86_400_000);
  if (daysOut < 7 || daysOut > 70) {
    return fail('start_week', 'Please pick a Monday between one week and ten weeks from today.');
  }

  const idempotencyKey = text(body.idempotency_key);
  if (!idempotencyKey || idempotencyKey.length > MAX.idempotency_key) {
    return fail('idempotency_key', 'Please try that again.');
  }

  return {
    ok: true,
    value: {
      package_id: packageId,
      giver_name: giverName,
      giver_email: giverEmail,
      recipient_name: recipientName,
      address,
      city,
      postal_code: postalCode,
      message,
      start_week: startWeek,
      idempotency_key: idempotencyKey,
      // Kept raw on purpose: the validators for these two live in src/shared/attribution.ts and
      // are applied by the API layer, so this module stays free of runtime imports.
      ga_client_id: text(body.ga_client_id),
      ga_session_id: text(body.ga_session_id),
      source: text(body.source).slice(0, 120),
    },
  };
}
