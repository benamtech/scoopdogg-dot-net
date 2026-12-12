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
 * THE ZIP IS RESOLVED THROUGH THE CALLER'S OWN CLIENT, not `resolveZip()`: that reads the pool,
 * and a gate inside a rolled-back transaction must be able to make this lead in the same
 * transaction it later rolls back.
 */
import {
  draftQuote, saveQuote, sendQuote, type Queryable, type QuoteRow,
} from './quotes.js';
import type { StripeMode } from './stripe.js';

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
const digits = (s: string) => s.replace(/\D/g, '');
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const FALLBACK_CITY = 'Outside current routes';

export type LeadInput = {
  name?: string;
  phone?: string;
  email?: string;
  address?: string;
  postal_code?: string;
  note?: string;
  customer_id?: string;
};

export type ChargeInput = LeadInput & {
  description?: string;
  amount_cents?: number;
  title?: string;
  /** Reuse a lead `lead-new` already made (a retry, or a lead picked from the list). */
  lead_id?: string;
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
export async function createAdminLead(q: Queryable, input: LeadInput, by: string): Promise<{ lead: Record<string, any>; out_of_area: boolean }> {
  // `leads` has no created_by column; the quote's own events record who sent it.
  void by;
  const name = str(input.name, 200);
  const typedPhoneRaw = digits(str(input.phone, 40));
  // A phone typed with a country code is still the same phone: strip the leading 1 so the
  // validator and the customer lookup see ten digits.
  const typedPhone = typedPhoneRaw.length === 11 && typedPhoneRaw.startsWith('1') ? typedPhoneRaw.slice(1) : typedPhoneRaw;
  const typedEmail = str(input.email, 200);
  const typedAddress = str(input.address, 300);
  const typedPostal = str(input.postal_code, 20);
  if (typedPhone && typedPhone.length !== 10) throw new ChargeError('Please enter a 10-digit phone number.', 400, 'phone');
  if (typedEmail && !EMAIL.test(typedEmail)) throw new ChargeError('Please enter a valid email address.', 400, 'email');
  if (typedAddress && typedAddress.length < 3) throw new ChargeError('Please enter the service address.', 400, 'address');
  if (typedPostal && !/^\d{5}$/.test(typedPostal)) throw new ChargeError('Please enter a 5-digit ZIP code.', 400, 'postal_code');

  let finalName = name;
  let phone = typedPhone;
  let email = typedEmail;
  let address = typedAddress;
  let postal = typedPostal;
  let city: string | null = null;
  let customerId: string | null = null;

  const customerIdIn = str(input.customer_id, 64);
  if (customerIdIn) {
    const { rows: [cu] } = await q.query(
      `select id, name, phone, email from customers where id = $1 and deleted_at is null`, [customerIdIn]);
    if (!cu) throw new ChargeError('That customer could not be found.', 404, 'not_found');
    const { rows: [prop] } = await q.query(
      `select address, city, postal_code from properties
        where customer_id = $1 and deleted_at is null order by created_at desc limit 1`, [cu.id]);
    customerId = cu.id;
    finalName = str(cu.name, 200) || finalName;
    const customerPhone = digits(str(cu.phone, 40));
    phone = customerPhone.length === 11 && customerPhone.startsWith('1') ? customerPhone.slice(1) : customerPhone;
    email = str(cu.email, 200);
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

  const notes = str(input.note, 4000) || 'Created from Charge for a job';
  const { rows: [lead] } = await q.query(
    `insert into leads (id, name, phone, email, address, city, service_slug, notes, source_page, status, kind, job_kinds,
                        postal_code, customer_id, created_at, updated_at)
     values (gen_random_uuid(), $1, $2, $3, $4, $5, 'custom-job', $6, 'admin-phone', 'new', 'custom', '{}'::text[], $7, $8, now(), now())
     returning *`,
    [finalName, phoneOk ? phone : 'not given', email, address, city, notes, postal, customerId]);
  return { lead, out_of_area };
}

/**
 * Charge for the job: a lead (new or reused), one quote line for the whole amount, the whole
 * amount as the deposit, and the quote link sent. `sendQuote` only sends the link; the Checkout
 * session is made when the customer approves the quote on that page.
 */
export async function chargeForJob(
  q: Queryable,
  input: ChargeInput,
  opts: { by: string; base: string; mode?: StripeMode },
): Promise<{
  lead: Record<string, any>; quote: QuoteRow; url: string; sms_href: string | null;
  email: string; number: string; out_of_area: boolean;
}> {
  const description = str(input.description, 300);
  if (description.length < 2) throw new ChargeError('Please describe the job in a line.', 400, 'description');
  const amount = Number(input.amount_cents);
  if (!Number.isInteger(amount) || amount < 1 || amount > 10_000_000) {
    throw new ChargeError('Enter the amount to charge, from $0.01 to $100,000.', 400, 'amount');
  }

  let lead: Record<string, any>;
  let out_of_area = false;
  const leadId = str(input.lead_id, 64);
  if (leadId) {
    const { rows: [existing] } = await q.query(`select * from leads where id = $1`, [leadId]);
    if (!existing) throw new ChargeError('That lead could not be found.', 404, 'not_found');
    lead = existing;
    const postal = str(existing.postal_code, 20);
    if (/^\d{5}$/.test(postal)) out_of_area = !(await zipAnswer(q, postal)).served;
  } else {
    const made = await createAdminLead(q, input, opts.by);
    lead = made.lead;
    out_of_area = made.out_of_area;
  }

  const draft = await draftQuote(q, lead.id, opts.by);
  await saveQuote(q, draft.id, {
    title: str(input.title, 200) || description,
    lines: [{ description, amount_cents: amount }],
    deposit_mode: 'fixed',
    deposit_fixed_cents: amount,
  }, opts.by);
  const sent = await sendQuote(q, draft.id, { by: opts.by, base: opts.base, mode: opts.mode });

  // A fresh row: `sendQuote` moves the quote from draft to sent and attaches the subscription.
  const { rows: [quote] } = await q.query(`select * from quotes where id = $1`, [draft.id]);
  const { rows: [freshLead] } = await q.query(`select * from leads where id = $1`, [lead.id]);
  return { lead: freshLead ?? lead, quote, url: sent.url, sms_href: sent.sms_href, email: sent.email, number: sent.number, out_of_area };
}
