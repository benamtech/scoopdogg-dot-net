/**
 * charge.ts — the job Josue closed on the phone, taken through the platform's own rails.
 *
 * A payment link made in the Stripe app lives on the business's Standard account with no
 * application fee, so AMTECH's share of that job is zero. The quote rail already carries the fee
 * (`server/lib/money.ts` is the one money door) and the monthly phone path already has its own
 * form. What was missing was a lead an owner could create: `quote-new` needs a `lead_id`, and
 * nothing in the admin made one. This file makes one, then hands the job to `quotes.ts` — draft,
 * one line, the whole amount as the deposit, send. No Checkout call here: the customer opens the
 * quote link and pays on that page, exactly like every other quote.
 *
 * ONE TAP IS ONE JOB. The owner is on a phone in a yard; a lost response makes him tap Send again,
 * and two live links to the same job means the customer can pay twice. The screen makes a
 * `request_id` when the Send step opens and a new one whenever any field changes; the lead row
 * stores it under a unique index with a fingerprint of the form, and a repeat returns the first
 * quote and link — unless the form changed, which is a 409, never a silent replay of the old job.
 * The chain — lead, draft, line, send — is one transaction, so a failure leaves no orphan lead and
 * no draft in his Quotes list. The mail goes out after that transaction commits, and the Stripe
 * mode is read before it opens (b8-fix2 F16/F17).
 *
 * THE ZIP IS RESOLVED THROUGH THE CALLER'S OWN CLIENT, not `resolveZip()`: that reads the pool,
 * and a gate inside a rolled-back transaction must be able to make this lead in the same
 * transaction it later rolls back.
 */
import {
  draftQuote, saveQuote, sendQuoteTx, emailQuote, inTx, type Queryable, type QuoteRow, type SentQuote,
} from './quotes.js';
import { chargeAmountProblem } from '../../src/shared/quote-math.js';
import { requestFingerprint } from '../../src/shared/charge-fingerprint.js';
import { customerPhoneKey, formatPhone, isUuid, phoneDigits } from '../../src/shared/contact.js';
import { currentMode, type StripeMode } from './stripe.js';

export class ChargeError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'charge_error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const REQUEST_KEY = /^[A-Za-z0-9_-]{8,64}$/;
const FALLBACK_CITY = 'Outside current routes';

export type LeadInput = {
  name?: string;
  phone?: string;
  email?: string;
  address?: string;
  postal_code?: string;
  note?: string;
  customer_id?: string;
  /** One per form submit, so a retried tap returns the first lead instead of making a second. */
  request_id?: string;
  /**
   * The normalized form behind `request_id`, hashed. Internal to `chargeForJob`: it is what makes
   * a repeat with edited fields a 409 instead of a replay of the first job (b8-fix2 F16).
   */
  request_fingerprint?: string;
};

export type ChargeInput = LeadInput & {
  description?: string;
  amount_cents?: number;
  title?: string;
  /** The rate-card tier the price came from. The server checks the amount against it. */
  tier_id?: string;
};

/** What the ZIP says: served, and the two city names the row carries. */
type ZipAnswer = { served: boolean; area_name: string | null; city_name: string | null };

async function zipAnswer(q: Queryable, postal: string): Promise<ZipAnswer> {
  const { rows: [z] } = await q.query(
    `select z.area_slug, z.city_name, a.name as area_name, a.bookable
       from area_postal_codes z left join service_areas a on a.slug = z.area_slug
      where z.postal_code = $1`, [postal]);
  // `bookable` is Josue's switch; a city he turned off is known and not served, the same answer
  // `resolveZip` gives a visitor. An out-of-area job is allowed here, and flagged.
  return { served: Boolean(z?.area_slug && z.bookable), area_name: z?.area_name ?? null, city_name: z?.city_name ?? null };
}

/**
 * A lead the owner typed or picked while on the phone. Existing customers bring their name,
 * phone, email and latest property; a typed address or ZIP wins over the property's.
 */
export async function createAdminLead(
  q: Queryable,
  input: LeadInput,
  by: string,
): Promise<{ lead: Record<string, any>; out_of_area: boolean; replay?: boolean }> {
  if (!input || typeof input !== 'object') throw new ChargeError('Send the customer as a JSON object.', 400, 'body');
  // `leads` has no created_by column; the quote's own events record who sent it.
  void by;
  const name = str(input.name, 200);
  const typedPhone = phoneDigits(str(input.phone, 40));
  const typedEmail = str(input.email, 200);
  const typedAddress = str(input.address, 300);
  const typedPostal = str(input.postal_code, 20);
  const requestKey = str(input.request_id, 64);
  if (typedPhone && typedPhone.length !== 10) throw new ChargeError('Please enter a 10-digit phone number.', 400, 'phone');
  if (typedEmail && !EMAIL.test(typedEmail)) throw new ChargeError('Please enter a valid email address.', 400, 'email');
  if (typedAddress && typedAddress.length < 3) throw new ChargeError('Please enter the service address.', 400, 'address');
  if (typedPostal && !/^\d{5}$/.test(typedPostal)) throw new ChargeError('Please enter a 5-digit ZIP code.', 400, 'postal_code');
  if (requestKey && !REQUEST_KEY.test(requestKey)) throw new ChargeError('That request could not be identified.', 400, 'request_id');

  let finalName = name;
  let phone = typedPhone;
  let email = typedEmail;
  let address = typedAddress;
  let postal = typedPostal;
  let city: string | null = null;
  let customerId: string | null = null;

  const customerIdIn = str(input.customer_id, 64);
  if (customerIdIn) {
    // A malformed id is a bad request, not a Postgres cast error.
    if (!isUuid(customerIdIn)) throw new ChargeError('That customer could not be found.', 404, 'not_found');
    const { rows: [cu] } = await q.query(
      `select id, name, phone, email from customers where id = $1 and deleted_at is null`, [customerIdIn]);
    if (!cu) throw new ChargeError('That customer could not be found.', 404, 'not_found');
    const { rows: [prop] } = await q.query(
      `select address, city, postal_code from properties
        where customer_id = $1 and deleted_at is null order by created_at desc limit 1`, [cu.id]);
    customerId = cu.id;
    // Typed values win over the record (b8-fix2 F20): a corrected name or number the owner typed
    // after picking the customer is the one on the job. A record with a 7-digit phone and no
    // email must not refuse a good number he just typed.
    finalName = name || str(cu.name, 200);
    phone = typedPhone || phoneDigits(str(cu.phone, 40));
    email = typedEmail || str(cu.email, 200);
    if (!typedAddress && prop) address = str(prop.address, 300);
    if (!typedPostal && prop) {
      postal = str(prop.postal_code, 20);
      // The property is the record of where this customer is serviced; keep its city unless the
      // owner typed a different ZIP, in which case the ZIP decides.
      city = str(prop.city, 200) || null;
    }
  }

  if (finalName.length < 2) throw new ChargeError("Please enter the customer's name.", 400, 'name');
  if (address.length < 3) throw new ChargeError('Please enter the service address.', 400, 'address');
  if (!/^\d{5}$/.test(postal)) throw new ChargeError('Please enter a 5-digit ZIP code.', 400, 'postal_code');
  const phoneOk = phone.length === 10;
  if (!phoneOk && !EMAIL.test(email)) throw new ChargeError('Please enter a phone number or an email address.', 400, 'contact');

  const zip = await zipAnswer(q, postal);
  const out_of_area = !zip.served;
  if (!city) city = zip.served ? (zip.area_name || zip.city_name || FALLBACK_CITY) : (zip.city_name || FALLBACK_CITY);

  // A phone with no number still needs a key that is unique to this person: the address, never a
  // shared placeholder. See src/shared/contact.ts.
  const storedPhone = formatPhone(phone) || customerPhoneKey('', email) || phone;

  const notes = str(input.note, 4000) || 'Created from Charge for a job';
  const fingerprint = str(input.request_fingerprint, 64);
  const { rows: [lead] } = await q.query(
    `insert into leads (id, name, phone, email, address, city, service_slug, notes, source_page, status, kind, job_kinds,
                        postal_code, customer_id, out_of_area, request_key, request_fingerprint, created_at, updated_at)
     values (gen_random_uuid(), $1, $2, $3, $4, $5, 'custom-job', $6, 'admin-phone', 'new', 'custom', '{}'::text[], $7, $8, $9, $10, $11, now(), now())
     on conflict (request_key) where request_key is not null do nothing
     returning *`,
    [finalName, storedPhone, email, address, city, notes, postal, customerId, out_of_area, requestKey || null, fingerprint || null]);
  if (lead) return { lead, out_of_area };

  // A concurrent tap with the same request_id won the insert. Its row is visible by now (the
  // conflict waited for that transaction), so hand back that lead; the caller replays its quote.
  const { rows: [prior] } = await q.query(`select * from leads where request_key = $1`, [requestKey]);
  if (!prior) throw new ChargeError('That job is already being saved. Try again in a moment.', 409, 'in_progress');
  // The same key is only the same job while the form is the same. The owner tapped Back and
  // changed the price or the wording: answering with the first job would show him one amount and
  // ask the customer for another (b8-fix2 F16).
  if (fingerprint && prior.request_fingerprint && prior.request_fingerprint !== fingerprint) {
    throw new ChargeError('This form changed; send it again', 409, 'request_changed');
  }
  return { lead: prior, out_of_area: Boolean(prior.out_of_area), replay: true };
}

type ReplayAnswer = {
  lead: Record<string, any>; quote: QuoteRow; url: string; sms_href: string | null;
  email: string; number: number; out_of_area: boolean;
};

/**
 * A repeat of a tap that already made a job: the first quote and its link, never a second one.
 */
async function replayCharge(q: Queryable, lead: Record<string, any>, base: string): Promise<ReplayAnswer> {
  const { rows: [quote] } = await q.query(
    `select * from quotes where lead_id = $1 and state <> 'draft' order by number desc limit 1`, [lead.id]);
  if (!quote) throw new ChargeError('That job is already being saved. Try again in a moment.', 409, 'in_progress');
  const stored = (lead.charge_result ?? {}) as { email?: string };
  // `pending` is what the first tap wrote before mailing; a process that died between the commit
  // and the send, or a lost `charge_result` update, is "may not have gone out" — never "none"
  // (b8-fix3 F27). An older row with no result and an address was given an email too.
  const mailed = stored.email === 'pending' ? 'unknown'
    : stored.email ?? (str(lead.email, 200) ? 'unknown' : 'none');
  return {
    lead, quote: quote as QuoteRow, url: `${base}/quote/${lead.request_token}`,
    sms_href: null as string | null, email: mailed, number: quote.number as number,
    out_of_area: Boolean(lead.out_of_area),
  };
}

/**
 * Charge for the job: a lead, one quote line for the whole amount, the whole amount as the
 * deposit, and the quote link sent. `sendQuoteTx` sends the link and `emailQuote` mails it; the
 * Checkout session is made when the customer approves the quote on that page.
 */
export async function chargeForJob(
  q: Queryable,
  input: ChargeInput,
  opts: { by: string; base: string; mode?: StripeMode },
): Promise<{
  lead: Record<string, any>; quote: QuoteRow; url: string; sms_href: string | null;
  email: string; number: string | number; out_of_area: boolean;
}> {
  if (!input || typeof input !== 'object') throw new ChargeError('Send the job as a JSON object.', 400, 'body');
  const description = str(input.description, 300);
  if (description.length < 2) throw new ChargeError('Please describe the job in a line.', 400, 'description');
  const amountProblem = chargeAmountProblem(input.amount_cents);
  if (amountProblem) throw new ChargeError(amountProblem, 400, 'amount');
  const amount = input.amount_cents as number;
  const tierId = str(input.tier_id, 64);

  // Everything slow or networked is decided before the transaction opens: the Stripe mode is a
  // settings read on the pool, and the fingerprint is pure. A charge that held a pool connection
  // through either one waited on itself and stalled (b8-fix2 F17).
  const mode = opts.mode ?? await currentMode();
  const fingerprint = requestFingerprint(input);

  const done = await inTx<{ replay: ReplayAnswer } | { sent: SentQuote; quote: QuoteRow; lead: Record<string, any>; out_of_area: boolean }>(q, async (c) => {
    // A price that came from the rate card is checked against the card, not trusted from the
    // form: a stale disabled box on a phone cannot send a number the card never said.
    if (tierId) {
      if (!isUuid(tierId)) throw new ChargeError('That price is no longer on the rate card.', 400, 'tier');
      const { rows: [tier] } = await c.query(
        `select price_cents, status from service_tiers where id = $1`, [tierId]);
      if (!tier || tier.status === 'retired') throw new ChargeError('That price is no longer on the rate card.', 400, 'tier');
      if (tier.price_cents == null) throw new ChargeError('That tier has no price; type the amount instead.', 400, 'tier');
      if (tier.price_cents !== amount) throw new ChargeError('The amount does not match the rate-card price.', 400, 'tier_amount');
    }

    const made = await createAdminLead(c, { ...input, request_fingerprint: fingerprint }, opts.by);
    if (made.replay) return { replay: await replayCharge(c, made.lead, opts.base) } as const;

    const draft = await draftQuote(c, made.lead.id, opts.by);
    await saveQuote(c, draft.id, {
      title: str(input.title, 200) || description,
      lines: [{ description, amount_cents: amount }],
      deposit_mode: 'fixed',
      deposit_fixed_cents: amount,
    }, opts.by);
    // Database only: `sendQuoteTx` moves the quote to sent and attaches the subscription. The
    // mail is a separate step after this transaction commits.
    const sent = await sendQuoteTx(c, draft.id, { by: opts.by, base: opts.base, mode });

    // A fresh row: the quote is no longer a draft and the lead is 'quoted'.
    const { rows: [quote] } = await c.query(`select * from quotes where id = $1`, [draft.id]);
    const { rows: [freshLead] } = await c.query(`select * from leads where id = $1`, [made.lead.id]);
    // What the first tap intended to mail, written in the same transaction as the job: if the
    // process dies between this commit and the send, the replay must not claim "no email was
    // given" (b8-fix3 F27). `pending` means "may not have gone out", never "sent".
    await c.query(`update leads set charge_result = $2::jsonb where id = $1`,
      [made.lead.id, JSON.stringify({ email: str(freshLead?.email, 200) ? 'pending' : 'none', number: quote.number })]);
    return { sent, quote, lead: freshLead ?? made.lead, out_of_area: made.out_of_area } as const;
  });
  if ('replay' in done) return done.replay;

  // After the commit, so a rollback can never leave a customer holding a link to a job that does
  // not exist. `charge_result` records what the first tap actually did, for the replay.
  const email = await emailQuote(done.sent);
  await q.query(`update leads set charge_result = $2::jsonb, updated_at = now() where id = $1`,
    [done.lead.id, JSON.stringify({ email, number: done.sent.qt.number })]).catch(() => {});

  return {
    lead: done.lead, quote: done.quote, url: done.sent.url, sms_href: done.sent.sms_href,
    email, number: done.sent.qt.number, out_of_area: done.out_of_area,
  };
}
