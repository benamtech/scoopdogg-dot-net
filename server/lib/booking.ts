/**
 * Booking: address -> package -> price -> start day -> contact -> pay the first month -> account.
 *
 * Ben, 2026-09-16: "the whole point is that they can book directly ... the goal of course is
 * to get them to pay the deposit for the month of service." P13 §3 is the journey; this file is
 * the part a browser cannot fake.
 *
 * THREE RULES
 *  1. The server re-prices everything from its own rows with the shared resolver. The browser
 *     sends choices, never amounts.
 *  2. A booking is written BEFORE money moves, as `deposit_pending`, so a payment that succeeds
 *     while the tab is closing still has a row to land on (the webhook and the return page both
 *     complete it, idempotently).
 *  3. Never a dead end. If payments are not connected in this mode yet, the booking is saved as
 *     a request, Josue is told, and the customer is told he will confirm.
 */
import type Stripe from 'stripe';
import { db } from './db.js';
import { tellEmployee } from './employee.js';
import { sendEmail, demoMode } from './notify.js';
import { appendEvent } from './events.js';
import { loadCatalog } from './catalog-db.js';
import { currentMode, resolve, priceForPackage, couponForOffers, connection, probeAccount, probeIsFresh, stripeFor, type StripeMode } from './stripe.js';
// The charge itself belongs to money.ts, which is the ONE file allowed to create one. This file
// decides WHAT is being sold; it does not decide what AMTECH takes. gates/one-money-door.mjs.
import { startSubscription, chargeOnce, feeCentsFor } from './money.js';
import { resolveZip, sessionConverted } from './funnel.js';
// The words, from the same module the browser renders them with. server/lib/consent.ts writes
// the row; src/shared/consent.ts is the single author of the sentence. R9, and step 6.
import { renewalTerms, acknowledgmentHtml } from '../../src/shared/consent.js';
import { recordConsent } from './consent.js';
import { openSessionForCustomer } from './customer-auth.js';
import { quoteBooking, quoteOneTime, startDates, formatCents, weekdayName, catchUpFor, planNames } from '../../src/shared/pricing.js';
import { graphOf, refusedTogether } from '../../src/shared/service-graph.js';
import { attributionMetadata, gaClientId, gaSessionId } from '../../src/shared/attribution.js';
import { safeError, type ApiResponse } from './http.js';

// Re-exported for callers that already import this module: the webhook and the tests both read
// the same functions, and there is one author of the metadata shape (src/shared/attribution.ts).
export { attributionMetadata, gaClientId, gaSessionId };

export type BookingInput = {
  address: string;
  city: string;
  postal_code?: string;
  /** A recurring plan. Empty when this is a one-time job. */
  package_id: string;
  /** A one-time job: the priced tier the customer chose (P16 §3). */
  tier_id?: string;
  /** P16 §5. 'prepay' charges the first month now; 'payafter' saves the card and charges the
   *  day after visit one. Anything else is refused rather than guessed. */
  lane?: 'prepay' | 'payafter';
  /** The browser's funnel session, so the booking can be tied to the steps that led to it. */
  session_id?: string;
  extra_tier_ids?: string[];
  with_package_ids?: string[];
  last_cleaned?: string | null;
  start_date: string;
  name: string;
  email: string;
  phone: string;
  gate_code?: string;
  access_notes?: string;
  dog_names?: string;
  source?: string;
  /** The landing page path, captured once per tab by the layout's source script. */
  entry?: string | null;
  /** GA4's client id from `_ga`, so the webhook can send a purchase to the right property. */
  ga_client_id?: string | null;
  /** GA4's session id from `_ga_<container>`, so the purchase lands in the right visit. */
  ga_session_id?: string | null;
  idempotency_key: string;
  /**
   * The renewal sentence the customer actually read, sent back as a witness. The server
   * re-renders it from its own rows and refuses the booking if the two differ - so this is
   * never trusted as input, only compared. §17602(a)(4). Null on a one-time job, which has no
   * renewal to consent to.
   */
  consent_text?: string | null;
  /** Trimmed request metadata that makes the consent record verifiable. Set by the API layer. */
  consent_ip?: string | null;
  consent_user_agent?: string | null;
  /**
   * WHERE THE BOOKING WAS MADE. Set by server code only (api/mcp.ts), never read from a request
   * body, so a browser cannot choose it. 'chatgpt' books the chosen day with NO card and NO
   * renewal consent: ChatGPT may not take payment for a service (plugin guidelines), so the
   * booking goes down the request path and Josue confirms it, then sends the billing invite
   * (which records the consent, server/lib/invites.ts) or takes payment on the day.
   */
  channel?: 'site' | 'chatgpt';
};

export class BookingError extends Error {
  constructor(public code: string, public userMessage: string, public status = 400) { super(code); }
}

const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const todayLA = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
const normPhone = (p: string) => {
  const d = p.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : p.trim();
};

export function parseInput(body: Record<string, unknown>): BookingInput {
  const input: BookingInput = {
    address: str(body.address, 300),
    city: str(body.city, 80),
    postal_code: str(body.postal_code, 12),
    package_id: str(body.package_id, 60),
    tier_id: str(body.tier_id, 60),
    lane: body.lane === 'payafter' ? 'payafter' : 'prepay',
    session_id: str(body.session_id, 60),
    extra_tier_ids: Array.isArray(body.extra_tier_ids) ? body.extra_tier_ids.map((x) => str(x, 60)).filter(Boolean).slice(0, 12) : [],
    with_package_ids: Array.isArray(body.with_package_ids) ? body.with_package_ids.map((x) => str(x, 60)).filter(Boolean).slice(0, 3) : [],
    last_cleaned: str(body.last_cleaned, 30) || null,
    start_date: str(body.start_date, 10),
    name: str(body.name, 120),
    email: str(body.email, 200).toLowerCase(),
    phone: normPhone(str(body.phone, 40)),
    gate_code: str(body.gate_code, 60),
    access_notes: str(body.access_notes, 1000),
    dog_names: str(body.dog_names, 200),
    source: str(body.source, 120),
    entry: str(body.entry, 200) || null,
    ga_client_id: gaClientId(body.ga_client_id),
    ga_session_id: gaSessionId(body.ga_session_id),
    idempotency_key: str(body.idempotency_key, 80),
    consent_text: body.consent_text == null ? null : str(body.consent_text, 1000),
  };
  if (!input.address || !input.city) throw new BookingError('address', 'Please enter your address.');
  if (!input.package_id && !input.tier_id) throw new BookingError('package', 'Please choose a plan.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.start_date)) throw new BookingError('start_date', 'Please pick your start day.');
  if (!input.name || input.name.length < 2) throw new BookingError('name', 'Please enter your name.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.email)) throw new BookingError('email', 'Please enter a valid email address.');
  if (input.phone.replace(/\D/g, '').length < 10) throw new BookingError('phone', 'Please enter a 10-digit phone number.');
  if (!input.idempotency_key) throw new BookingError('idempotency', 'Please try again.');
  return input;
}

/**
 * Everything the price step and the checkout both need, computed once, on the server.
 *
 * THE ZIP IS THE FIRST QUESTION NOW (P16 §2), so the area may arrive either as a city slug or as
 * five digits. A ZIP that resolves to a city we serve is the same answer as picking that city
 * from a list; a ZIP that is known and not served is a different sentence from one we have never
 * heard of, and both of those are refusals rather than a shrug.
 */
export async function priceBooking(input: Pick<BookingInput, 'city' | 'package_id' | 'extra_tier_ids' | 'with_package_ids' | 'start_date'> & { postal_code?: string; tier_id?: string; last_cleaned?: string | null }) {
  const catalog = await loadCatalog();
  let slug = input.city;
  if (!slug && input.postal_code) {
    const z = await resolveZip(input.postal_code);
    if (!z.known) throw new BookingError('zip_unknown', `We don't recognise ${input.postal_code}. Check it, or leave your address and we'll come back to you.`, 422);
    if (!z.served) throw new BookingError('zip_unserved', `We're not on a route in ${input.postal_code} yet. Leave your address and we'll tell you the week we are.`, 422);
    slug = z.area_slug;
  }
  const area = catalog.areas.find((a) => a.slug === slug);
  if (!area || !area.bookable) throw new BookingError('area', 'We are not on a route there yet.', 422);

  // A one-time job is priced from its own tier and has no package, no offer and no monthly
  // anything. It still gets start dates, because it still has to be driven to.
  if (input.tier_id && !input.package_id) {
    const one = quoteOneTime(catalog, input.tier_id, input.extra_tier_ids ?? []);
    if (!one.ok) {
      throw new BookingError(one.reason, one.reason === 'requires_quote' || one.reason === 'from_price'
        ? 'That one needs a quick look first — we will confirm the price with you.'
        : 'Please choose what you need again.');
    }
    if (refusedTogether(graphOf(catalog), one.service.slug, one.extras.map((e) => e.service.slug), [])) {
      throw new BookingError('not_together', 'Those two do not go together. Please choose again.');
    }
    return { catalog, area, quote: null, oneTime: one, dates: await startDatesFor(catalog, area) };
  }

  const quote = quoteBooking(catalog, { packageId: input.package_id, extraTierIds: input.extra_tier_ids, withPackageIds: input.with_package_ids });
  if (!quote.ok) throw new BookingError(quote.reason, quote.reason === 'extra_requires_quote' ? 'That add-on needs a quick quote first.' : 'Please choose your plan again.');
  // The first-visit catch-up comes from the "last cleaned" answer, so it is the one thing excused.
  const extraSlugs = (input.extra_tier_ids ?? []).map((id) => catalog.tiers.find((t) => t.id === id))
    .filter((t) => t && !(input.last_cleaned && t.covers_last_cleaned?.includes(input.last_cleaned))).map((t) => t!.service_slug);
  const planSlugs = (input.with_package_ids ?? []).map((id) => catalog.packages.find((p) => p.id === id)!.service_slug);
  if (refusedTogether(graphOf(catalog), quote.package.service_slug, extraSlugs, planSlugs)) {
    throw new BookingError('not_together', 'Those two do not go together. Please choose again.');
  }

  return { catalog, area, quote, oneTime: null, dates: await startDatesFor(catalog, area) };
}

type LoadedCatalog = Awaited<ReturnType<typeof loadCatalog>>;

/** The days a customer may pick, from the area's route days, the capacity and what is booked. */
async function startDatesFor(catalog: LoadedCatalog, area: LoadedCatalog['areas'][number]) {
  const serviceDays = (catalog.settings.get('schedule.service_days') as number[]) ?? [0, 1, 2, 3, 4, 5, 6];
  const leadDays = Number(catalog.settings.get('schedule.new_customer_start_days') ?? 3);
  const windowDays = Number(catalog.settings.get('booking.start_window_days') ?? 14);
  const capacity = Number(catalog.settings.get('schedule.day_capacity') ?? 20);
  const { rows: taken } = await db().query(
    `select scheduled_for::text as d, count(*)::int n from visits
      where scheduled_for between current_date and current_date + $1::int and state not in ('cancelled','skipped')
      group by 1`, [leadDays + windowDays]);
  return startDates({
    today: todayLA(), areaWeekdays: area.service_weekdays ?? [], serviceDays, leadDays, windowDays, dayCapacity: capacity,
    taken: Object.fromEntries(taken.map((r: { d: string; n: number }) => [r.d, r.n])), max: 6,
  });
}

type Priced = Awaited<ReturnType<typeof priceBooking>>;

/**
 * Can this booking take money right now?
 *
 * The stored `card_payments_status` is a TIMESTAMPED CLAIM, not a state. It used to be
 * trusted at any age, which fails in both directions: a capability that lapsed after the
 * last probe keeps the checkout open until a charge dies at Stripe, and a stale negative
 * sends a customer down the request lane while the account is fine. So an old reading is
 * re-asked rather than believed, whichever way it points (see PROBE_TTL_MS).
 */
export async function paymentsReady(mode: StripeMode): Promise<boolean> {
  const conn = await connection(mode);
  if (!conn?.account_id) return false;
  if (conn.card_payments_status === 'active' && probeIsFresh(conn)) return true;
  const fresh = await probeAccount(mode).catch(() => null);
  if (fresh?.source === 'none') {
    // Stripe did not answer. Fall back to the last thing actually measured rather than to a
    // guess in either direction — probeAccount left it alone precisely so this can read it.
    return conn.card_payments_status === 'active';
  }
  return Boolean(fresh?.ready);
}

export async function createBooking(input: BookingInput, base: string) {
  const priced = await priceBooking(input);
  const { area, dates, oneTime } = priced;
  const quote = priced.quote;
  const chosen = dates.find((d) => d.date === input.start_date);
  if (!chosen || chosen.full) throw new BookingError('start_date', 'That day just filled up. Please pick another.', 409);
  if (!quote && !oneTime) throw new BookingError('price', 'Please choose your plan again.');

  // Idempotent on the browser's key: a double-click or a retry returns the same booking.
  const { rows: prior } = await db().query(
    // Stripe's checkout link dies after 24 hours, so an older one is not worth handing back.
    `select id, state, booking_answers->>'checkout_url' as url from subscriptions
      where booking_answers->>'idempotency_key' = $1 and created_at > now() - interval '23 hours' order by created_at desc limit 1`,
    [input.idempotency_key]);
  if (prior[0]?.url && prior[0].state === 'deposit_pending') return { mode: 'checkout' as const, url: prior[0].url as string, booking_id: prior[0].id as string };

  /**
   * WHERE THIS BOOKING CAME FROM, read once from the funnel session it names.
   *
   * The session's `source` was written by the layout's first-page script (a host, `paid.*`,
   * `gbp-book`, `gate`); the browser's `source` is the fallback. A source that starts with '/'
   * is a LANDING PAGE, not a channel — that belongs in `entry`, and storing it as a channel
   * would put a URL where the growth board reads a referrer. The area is the booking's own city
   * (a slug), falling back to the session's.
   */
  const funnel = input.session_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.session_id)
    ? (await db().query(`select source, area_slug from funnel_sessions where id = $1`, [input.session_id])).rows[0] ?? null
    : null;
  const sessionSource = typeof funnel?.source === 'string' && funnel.source ? funnel.source as string : null;
  const bodySource = input.source && !input.source.startsWith('/') ? input.source : null;
  const attribution = attributionMetadata({
    // 'direct' is the same word the growth board uses for a typed URL or a stripped referrer:
    // a real answer, not a gap, and better on a Stripe payment than an absent key.
    source: sessionSource ?? bodySource ?? 'direct',
    entry: input.entry,
    area_slug: input.city || (typeof funnel?.area_slug === 'string' ? funnel.area_slug : null),
    ga_client_id: input.ga_client_id,
    ga_session_id: input.ga_session_id,
  });

  /**
   * THE CATCH-UP CHARGE, ENFORCED HERE AND NOT ONLY ON THE SCREEN.
   *
   * Josue, 2026-09-19: "when yard has not been cleaned longer than a couple weeks it would
   * increase price because the default price is based on having a weekly clean."
   *
   * The browser derives the same thing from the same rows and preselects the tier, but a
   * pricing rule that only the browser applies is a pricing rule anybody can skip by posting
   * the form without it. So the server recomputes it from `last_cleaned` and refuses a booking
   * whose extras do not carry the tier the answer requires.
   *
   * THE QUOTE BAND DOES NOT TAKE A CARD. Josue's own ladder says a yard six weeks or more
   * behind needs his eyes, so there is no number to charge and the booking goes down the
   * request path — the same path a booking takes when payments are not connected, for the same
   * reason: we will not invent a price, and we will not dead-end the customer either.
   */
  const catalogNow = await loadCatalog();
  const cleanupPolicy = String(catalogNow.settings.get('booking.initial_cleanup_policy') ?? 'offer_optional');
  const catchUp = quote && quote.ok
    ? catchUpFor(catalogNow, quote.package.service_slug, input.last_cleaned)
    : { kind: 'none' as const };
  const catchUpRequired = cleanupPolicy === 'required_beyond_two_weeks';

  if (catchUpRequired && catchUp.kind === 'charge'
      && !(input.extra_tier_ids ?? []).includes(catchUp.tier.id)) {
    throw new BookingError('catch_up_missing',
      'Your first visit needs a catch-up clean because the yard is more than a couple of weeks behind. Please go back a step so we can show you the price.', 409);
  }
  const needsFirstVisitQuote = catchUpRequired && catchUp.kind === 'quote';

  const mode = await currentMode();
  // A first visit Josue has to price himself is not a checkout, whatever Stripe's state is.
  const viaChatgpt = input.channel === 'chatgpt';
  const ready = (await paymentsReady(mode)) && !needsFirstVisitQuote && !viaChatgpt;

  // LANE B ONLY EXISTS WHEN THE SETTINGS SAY SO, and only for a recurring plan: a one-time job
  // has no second month to trial into. `booking.lanes_enabled` is a row (migration 018).
  const lanesEnabled = String((await loadCatalog()).settings.get('booking.lanes_enabled') ?? 'prepay');
  // Pay-after is for a plan with nothing else on the first charge. Stripe bills one-time items the
  // day a trial starts, so an add-on or a job here would take money on a day we promised none.
  const payAfter = Boolean(quote) && input.lane === 'payafter' && lanesEnabled.includes('payafter') && !quote!.extrasCents;
  const offsetDays = Number((await loadCatalog()).settings.get('booking.payafter_charge_offset_days') ?? 1);
  // The DATE, never "later". Days from today to the day after the first visit, which is the
  // number Stripe wants and the date the customer is shown - computed once, from one place.
  const trialDays = payAfter
    ? Math.max(1, Math.round((Date.parse(`${chosen.date}T12:00:00Z`) - Date.parse(`${todayLA()}T12:00:00Z`)) / 86_400_000) + offsetDays)
    : 0;
  const firstChargeOn = payAfter
    ? new Date(Date.parse(`${todayLA()}T12:00:00Z`) + trialDays * 86_400_000).toISOString().slice(0, 10)
    : null;

  /**
   * THE RENEWAL TERMS, RE-RENDERED HERE FROM OUR OWN ROWS. §17602(a)(4), R9 §2.
   *
   * The browser sent the sentence it showed. This does not trust it — it rebuilds the sentence
   * from the catalog the server just read and compares. Two things fall out of that:
   *
   *  1. A browser cannot negotiate its own terms. Sending nicer words gets the booking refused,
   *     not accepted, so `consents.text_shown` can never be a sentence nobody was shown.
   *  2. If the published price moved between the page load and the click, the sentences differ
   *     and the booking STOPS. That is the right failure: the alternative is charging a number
   *     the customer never saw, which is exactly what §17602(a)(7) calls a misrepresentation.
   *
   * A one-time job gets `null` here and no consent row. It neither renews nor continues, so the
   * article does not reach it, and a renewal sentence over it would be a false statement.
   */
  const settings = catalogNow.settings;
  // A ChatGPT booking agrees to nothing that renews: no card, no charge. The consent is taken when
  // the customer accepts Josue's billing invite.
  const terms = quote && quote.ok && !viaChatgpt
    ? renewalTerms({
        lane: payAfter ? 'payafter' : 'prepay',
        monthlyCents: quote.monthlyCents,
        firstChargeCents: quote.firstChargeCents,
        firstChargeOn,
        packageName: planNames(quote),
        priceMayChange: quote.flags.containsFromPrice,
        cancelEmail: String(settings.get('business.email') ?? ''),
        businessName: String(settings.get('business.name') ?? 'Scoop Dogg'),
      })
    : null;

  if (terms) {
    if (!input.consent_text) {
      throw new BookingError('consent', 'Please tick the box agreeing to the renewal terms.');
    }
    if (input.consent_text.trim() !== terms.sentence) {
      throw new BookingError('consent_stale',
        'Your plan or its price changed while you were booking. Please refresh the page and check the terms again.', 409);
    }
  }

  const client = await db().connect();
  let customerId: string, propertyId: string, subscriptionId: string;
  let consentId: string | null = null;
  try {
    await client.query('begin');
    const { rows: existing } = await client.query(
      `select id, lower(email) as email from customers where phone = $1 and deleted_at is null limit 1`, [input.phone]);
    if (existing[0] && existing[0].email !== input.email) {
      throw new BookingError('phone_in_use', 'That phone number is already on a Scoop Dogg account. Sign in, or call us and we will sort it out.', 409);
    }
    if (existing[0]) {
      customerId = existing[0].id;
      await client.query(`update customers set name = $2, updated_at = now() where id = $1`, [customerId, input.name]);
    } else {
      const { rows } = await client.query(
        `insert into customers (name, phone, email, preferred_payment, notes) values ($1,$2,$3,'card',$4) returning id`,
        [input.name, input.phone, input.email, input.dog_names ? `Dogs: ${input.dog_names}` : '']);
      customerId = rows[0].id;
    }
    // num_dogs is NULL when nobody asked - a turf or deep-clean customer has no dog count, and
    // writing 1 to satisfy a constraint would be inventing a fact (migration 019).
    // Read from whichever line is the scooping, which is not always the primary plan.
    const dogsMatch = quote ? /(\d+)\+? dogs?\b/.exec(quote.lines.filter((l) => l.kind === 'package').map((l) => l.label).join(' ')) : null;
    const { rows: prop } = await client.query(
      `insert into properties (customer_id, address, city, postal_code, num_dogs, gate_code, access_notes)
       values ($1,$2,$3,$4,$5,$6,$7) returning id`,
      [customerId, input.address, area.name, input.postal_code || null, dogsMatch ? Number(dogsMatch[1]) : null, input.gate_code || null, input.access_notes || '']);
    propertyId = prop[0].id;

    const extras = !quote ? oneTime!.extras.map((e) => ({ tier_id: e.tier.id, label: e.label, price_cents: e.cents })) : [
      ...quote.lines.filter((l) => l.kind === 'extra').map((l) => ({ tier_id: l.ref, label: l.label, price_cents: l.cents })),
      // A second plan on the same subscription (weekly scooping added to turf or yard care): same
      // weekly visit, one Stripe subscription, `monthly_price_cents` is the sum of both.
      ...quote.lines.filter((l) => l.kind === 'package' && l.ref !== quote.package.id).map((l) => ({ package_id: l.ref, label: l.label, monthly_cents: l.cents })),
    ];
    const offer = quote ? quote.appliedOffers[0] : undefined;
    // Everything billed a month: the plan, and any second plan booked with it.
    const priceCents = quote ? quote.monthlyCents : oneTime!.cents;
    const state = ready ? 'deposit_pending' : 'draft';
    // trialing is a real payment_state now (migration 022) and it is what lane B is.
    const paymentState = !ready ? 'none' : payAfter ? 'trialing' : 'pending';

    const { rows: sub } = await client.query(
      `insert into subscriptions (customer_id, property_id, service_slug, state, price_cents, price_basis, price_quantity,
                                  price_tier_label, priced_at, frequency, service_weekday, starts_on, package_id, package_version,
                                  monthly_price_cents, livemode, area_slug, extras, discount, booking_answers, source, payment_state)
       values ($1,$2,$3,$4,$5,null,null,$6,now(),$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17::jsonb,'online',$18)
       returning id`,
      [customerId, propertyId, quote ? quote.package.service_slug : oneTime!.service.slug, state,
       priceCents, quote ? quote.package.short_label : oneTime!.tier.label,
       quote ? quote.package.frequency : 'one_time', chosen.weekday, chosen.date,
       quote ? quote.package.id : null, quote ? quote.package.version : null,
       quote ? quote.monthlyCents : null, mode === 'live', area.slug,
       JSON.stringify(extras),
       offer ? JSON.stringify({ offer_id: offer.id, name: offer.name, percent_off: offer.percent_off, first_charge_cents: quote!.firstChargeCents }) : null,
       JSON.stringify({ idempotency_key: input.idempotency_key, last_cleaned: input.last_cleaned, source: input.source,
                        dog_names: input.dog_names, session_id: input.session_id || null, lane: oneTime ? 'onetime' : payAfter ? 'payafter' : 'prepay',
                        first_charge_on: firstChargeOn, tier_id: oneTime ? oneTime.tier.id : null,
                        // The same object that goes on the Checkout's metadata: the webhook reads
                        // ga_client_id from here for invoices that carry no session metadata.
                        attribution }),
       paymentState]);
    subscriptionId = sub[0].id;

    // §17602(a)(6). The consent row goes in THIS transaction — not before it (a consent for a
    // booking that then rolled back is a record of nothing) and not after it (a committed
    // subscription with no evidence behind it is the one state this table exists to prevent).
    if (terms) {
      consentId = await recordConsent(client, {
        customerId, subscriptionId, kind: 'renewal',
        textShown: terms.sentence,
        priceCents: quote!.monthlyCents,
        lane: payAfter ? 'payafter' : 'prepay',
        ip: input.consent_ip ?? null,
        userAgent: input.consent_user_agent ?? null,
      });
    }

    await appendEvent(client, {
      subjectKind: 'subscription', subjectId: subscriptionId, type: 'booking.created', to: state,
      actorKind: 'customer', actorId: customerId,
      payload: {
        package: quote ? quote.package.slug : oneTime!.tier.id,
        service: quote ? quote.package.service_slug : oneTime!.service.slug,
        shape: quote ? 'recurring' : 'one_time',
        lane: oneTime ? 'onetime' : payAfter ? 'payafter' : 'prepay',
        first_charge_cents: quote ? quote.firstChargeCents : oneTime!.cents,
        first_charge_on: firstChargeOn, starts_on: chosen.date, mode, payments_ready: ready,
        session_id: input.session_id || null,
      },
    });
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  if (input.session_id) await sessionConverted(input.session_id, subscriptionId).catch(() => {});

  if (!ready) {
    await notifyOwner('booking_owner', `Booking request: ${input.name} — ${quote ? quote.package.name : oneTime!.label}`, input, quote, chosen.label,
      viaChatgpt
        ? `Booked in ChatGPT for ${chosen.label}. No card was taken: ChatGPT does not take payment for a service. Confirm the day with the customer, then send the billing invite from their record or take payment on the day.${needsFirstVisitQuote ? ' The yard is more than six weeks behind, so price the first visit with them.' : ''}`
        : needsFirstVisitQuote
        ? `The yard has not been cleaned in ${input.last_cleaned === 'longer' ? 'more than six weeks' : 'a while'}, so your own catalog says the first visit needs a quote. No card was taken. Price the first visit and confirm it with the customer; the weekly plan is unaffected.`
        : 'Online payments are not connected in this mode yet, so this booking was saved without payment. Confirm it with the customer.');
    return { mode: 'request' as const, booking_id: subscriptionId, start_label: chosen.label };
  }

  // ---- Stripe: a Customer, then whichever of the three shapes this is --------------------
  const { stripe, account } = await resolve(mode);
  const stripeCustomerId = await stripeCustomer(stripe, account, mode, customerId, input);

  let session;
  if (oneTime) {
    // A one-time job pays with `application_fee_amount`, because application_fee_percent reaches
    // subscription invoices and nothing else (P17 §1). money.ts is still the only door.
    session = await chargeOnce({
      mode,
      customerId: stripeCustomerId,
      amountCents: oneTime.cents,
      lineItems: [
        { quantity: 1, price_data: { currency: 'usd', unit_amount: oneTime.jobCents, product_data: { name: oneTime.label } } },
        ...oneTime.extras.map((e) => ({ quantity: 1, price_data: { currency: 'usd', unit_amount: e.cents, product_data: { name: e.label } } })),
      ],
      metadata: { booking_id: subscriptionId, customer_id: customerId, tier_id: oneTime.tier.id, shape: 'one_time', ...attribution },
      submitMessage: `We'll be there ${chosen.label}.`,
      successUrl: `${base}/book/complete?session_id={CHECKOUT_SESSION_ID}&booking=${subscriptionId}`,
      cancelUrl: `${base}/book?resume=${subscriptionId}`,
      idempotencyKey: `onetime-${input.idempotency_key}`,
    });
  } else {
    const { priceId, productId } = await priceForPackage(mode, { ...quote!.package });
    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [{ price: priceId, quantity: 1 }];
    const productOf = new Map<string, string>([[quote!.package.id, productId]]);
    for (const l of quote!.lines.filter((x) => x.kind === 'package' && x.ref !== quote!.package.id)) {
      const other = priced.catalog.packages.find((p) => p.id === l.ref)!;
      const made = await priceForPackage(mode, { ...other });
      productOf.set(other.id, made.productId);
      lineItems.push({ price: made.priceId, quantity: 1 });
    }
    // Stripe takes one coupon per checkout, so one coupon carries every plan's first-month offer.
    const couponId = await couponForOffers(mode, quote!.appliedOffers.map((o) => ({
      id: o.id, name: o.name, value: o.percent_off, cents: o.cents, productId: productOf.get(o.package_id)!,
    })));
    for (const l of quote!.lines.filter((x) => x.kind === 'extra')) {
      lineItems.push({ quantity: 1, price_data: { currency: 'usd', unit_amount: l.cents, product_data: { name: l.label } } });
    }
    session = await startSubscription({
      mode,
      // The consent is a parameter of opening a subscription, not a check somebody remembers to
      // run. money.ts throws without it, so the only way to charge a renewal is to have written
      // down what the customer agreed to first. §17602(a)(2).
      consentId: consentId!,
      customerId: stripeCustomerId,
      lineItems,
      couponId,
      description: `${quote!.package.name} · starts ${chosen.label}`,
      metadata: { booking_id: subscriptionId, customer_id: customerId, package_slug: quote!.package.slug, lane: payAfter ? 'payafter' : 'prepay', ...attribution },
      submitMessage: payAfter
        ? `Nothing is charged today. Your first payment is ${niceDate(firstChargeOn!)}, after your first visit on ${chosen.label}. Cancel anytime from your account.`
        : `Starts ${chosen.label}. Your plan renews monthly — cancel anytime from your Scoop Dogg account.`,
      successUrl: `${base}/book/complete?session_id={CHECKOUT_SESSION_ID}&booking=${subscriptionId}`,
      cancelUrl: `${base}/book?resume=${subscriptionId}`,
      idempotencyKey: `checkout-${input.idempotency_key}`,
      trialPeriodDays: payAfter ? trialDays : null,
    });
  }

  await db().query(
    `update subscriptions set stripe_customer_id = $2, account_id = $3,
            booking_answers = booking_answers || jsonb_build_object('checkout_session', $4::text, 'checkout_url', $5::text)
      where id = $1`, [subscriptionId, stripeCustomerId, account, session.id, session.url]);
  return { mode: 'checkout' as const, url: session.url as string, booking_id: subscriptionId };
}

const niceDate = (d: string) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });

export async function stripeCustomer(stripe: Stripe, account: string, mode: StripeMode, customerId: string,
  input: Pick<BookingInput, 'name' | 'email' | 'phone' | 'address' | 'postal_code'>,
  q: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> } = db()) {
  const { rows } = await q.query(
    `select stripe_customer_id from stripe_customers where customer_id = $1 and livemode = $2 and account_id = $3`,
    [customerId, mode === 'live', account]);
  if (rows[0]) return rows[0].stripe_customer_id as string;
  const c = await stripe.customers.create({
    name: input.name, email: input.email, phone: input.phone,
    address: { line1: input.address, postal_code: input.postal_code || undefined, state: 'CA', country: 'US' },
    metadata: { scoopdogg_customer_id: customerId },
  }, { stripeAccount: account, idempotencyKey: `customer-${account}-${customerId}` });
  await q.query(
    `insert into stripe_customers (customer_id, livemode, account_id, stripe_customer_id) values ($1,$2,$3,$4) on conflict do nothing`,
    [customerId, mode === 'live', account, c.id]);
  return c.id;
}

// ---------------------------------------------------------------------------------------
// Completion: the return page and the webhook both call this; the second call is a no-op.
// ---------------------------------------------------------------------------------------

const paidSession = async (sub: { livemode: boolean; account_id: string }, sessionId: string) => ({
  session: await stripeFor(sub.livemode ? 'live' : 'test').checkout.sessions.retrieve(sessionId, {}, { stripeAccount: sub.account_id }),
});

export async function completeBooking(bookingId: string, sessionId: string | null, res: ApiResponse | null) {
  const { rows } = await db().query(
    `select s.*, c.name as customer_name, c.email as customer_email, p.address, p.city, pk.name as package_name
       from subscriptions s join customers c on c.id = s.customer_id join properties p on p.id = s.property_id
       left join packages pk on pk.id = s.package_id where s.id = $1`, [bookingId]);
  const sub = rows[0];
  if (!sub) throw new BookingError('not_found', 'We could not find that booking.', 404);

  // Only a booking still waiting to be paid can become active. A late webhook or a return page for
  // an old session must not bring back a plan that was cancelled or paused since.
  if (sub.state === 'deposit_pending' || sub.state === 'draft') {
    const mode: StripeMode = sub.livemode ? 'live' : 'test';
    const stripe = stripeFor(mode);
    const sid = sessionId ?? sub.booking_answers?.checkout_session;
    if (!sid) throw new BookingError('no_session', 'That booking has no payment yet.', 409);
    const oneTime = sub.frequency === 'one_time';
    const session = await stripe.checkout.sessions.retrieve(
      sid, { expand: oneTime ? ['payment_intent'] : ['subscription', 'invoice'] }, { stripeAccount: sub.account_id });
    if (session.metadata?.booking_id !== bookingId) throw new BookingError('mismatch', 'That payment does not match this booking.', 409);
    // `no_payment_required` is lane B: the card was collected and nothing was charged, which is
    // the whole promise. Treating it as unpaid would refuse the customer their own booking.
    if (session.status !== 'complete' || !['paid', 'no_payment_required'].includes(session.payment_status)) {
      throw new BookingError('unpaid', 'Your payment has not gone through yet.', 402);
    }

    const stripeSub = oneTime ? null : (session.subscription as Stripe.Subscription);
    const trialing = Boolean(stripeSub && stripeSub.status === 'trialing');
    const invoiceId = stripeSub
      ? (typeof stripeSub.latest_invoice === 'string' ? stripeSub.latest_invoice : stripeSub.latest_invoice?.id)
      : null;
    const invoice = invoiceId ? await stripe.invoices.retrieve(invoiceId, {}, { stripeAccount: sub.account_id }) : null;
    const periodEnd = stripeSub?.items?.data?.[0]?.current_period_end ?? null;
    const intent = oneTime ? (session.payment_intent as Stripe.PaymentIntent | null) : null;

    /**
     * WHO WON. The return page and the webhook both land here, in whichever order the internet
     * delivers them, and exactly one of them moves the row. That one sends the mail.
     *
     * Until 2026-11-01 only the return page sent it, behind a check that it had a browser to answer. When
     * the webhook arrived first it completed the booking with no `res`, the return page then found
     * the row already active, and neither mail ever went. That is what happened to the first live
     * paid booking (Oct 29, $179): Josue heard about it from the customer's phone call.
     */
    let won = false;
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rowCount } = await client.query(
        // `activated_at` is set once and never moved (migration 024): §17602(h) measures the
        // annual reminder from the moment the plan started, and a column that a reactivation
        // could push forward would quietly cancel a reminder that was already due.
        `update subscriptions set state = 'active', payment_state = $4, stripe_subscription_id = $2,
                current_period_end = to_timestamp($3), activated_at = coalesce(activated_at, now()),
                updated_at = now()
          where id = $1 and state in ('deposit_pending', 'draft')`,
        [bookingId, stripeSub?.id ?? null, periodEnd, trialing ? 'trialing' : 'ok']);
      if (rowCount) {
        won = true;
        // MONEY ROWS ONLY WHERE MONEY MOVED. A trial collects a card and charges nothing, so
        // writing a zero invoice and a zero payment would put a payment in the books that never
        // happened - and the growth board reads those rows.
        const paidCents = oneTime ? (intent?.amount_received ?? session.amount_total ?? 0)
                                  : (invoice?.amount_paid ?? session.amount_total ?? 0);
        const moved = !trialing && paidCents > 0;
        if (moved) {
          const fee = oneTime
            ? (intent?.application_fee_amount ?? await feeCentsFor(paidCents, mode))
            : Math.round(paidCents * (Number(stripeSub?.application_fee_percent ?? 0) / 100));
          const { rows: inv } = await client.query(
            `insert into invoices (customer_id, subscription_id, period_start, period_end, subtotal_cents, platform_fee_cents, total_cents,
                                   state, issued_at, paid_at, stripe_invoice_id, collection_method, livemode, account_id, hosted_invoice_url)
             values ($1,$2,$3::date,$4,$5,$6,$7,'paid',now(),now(),$8,'auto',$9,$10,$11)
             on conflict (stripe_invoice_id) where stripe_invoice_id is not null do update set state = 'paid' returning id`,
            [sub.customer_id, bookingId, sub.starts_on, periodEnd ? new Date(periodEnd * 1000).toISOString().slice(0, 10) : sub.starts_on,
             invoice?.subtotal ?? session.amount_subtotal ?? paidCents, fee, paidCents,
             invoice?.id ?? null, sub.livemode, sub.account_id, invoice?.hosted_invoice_url ?? null]);
          await client.query(
            `insert into payments (customer_id, invoice_id, kind, amount_cents, currency, stripe_payment_id, stripe_account_id, platform_fee_cents, state, livemode)
             values ($1,$2,'charge',$3,'usd',$4,$5,$6,'succeeded',$7) on conflict do nothing`,
            [sub.customer_id, inv[0].id, paidCents, invoice?.id ?? intent?.id ?? session.id, sub.account_id, fee, sub.livemode]);
        }
        await generateVisits(client, bookingId, sub.property_id, sub.starts_on, periodEnd, oneTime);
        await appendEvent(client, {
          subjectKind: 'subscription', subjectId: bookingId,
          type: oneTime ? 'onetime.charged' : trialing ? 'booking.trial_started' : 'subscription.activated',
          from: sub.state, to: 'active', actorKind: 'system',
          payload: {
            stripe_subscription: stripeSub?.id ?? null, invoice: invoice?.id ?? null,
            payment_intent: intent?.id ?? null, amount_paid: paidCents,
            trialing, first_charge_on: sub.booking_answers?.first_charge_on ?? null,
          },
        });
      }
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    // After the commit, and never able to fail the caller: the money is recorded by now, and a
    // webhook answered 500 here would retry into a no-op anyway. The daily run picks up a miss.
    // A test-mode booking is AMTECH's walk: Stripe posts its webhook to production too, where demo
    // mode is off, so without this our own verifiers would mail Josue. Demo runs mail the demo inbox.
    if (won && (sub.livemode || (await demoMode()).mode)) await sendWelcome(bookingId).catch((e) => safeError('booking:welcome', e));
  }

  // A sign-in only for whoever came back from Stripe with this booking's paid session. A booking id
  // alone sits in a URL, so it proves nothing about who is asking.
  if (res) {
    if (!sessionId) throw new BookingError('no_session', 'Sign in to see your booking.', 403);
    const { session } = await paidSession(sub, sessionId);
    if (session.metadata?.booking_id !== bookingId) throw new BookingError('mismatch', 'That payment does not match this booking.', 409);
    if (session.status !== 'complete') throw new BookingError('unpaid', 'Your payment has not gone through yet.', 402);
    await openSessionForCustomer(res, sub.customer_id);
  }
  const { rows: next } = await db().query(
    `select scheduled_for::text as d from visits where subscription_id = $1 and state = 'scheduled' and scheduled_for >= current_date order by scheduled_for limit 1`, [bookingId]);
  return {
    booking_id: bookingId,
    name: sub.customer_name,
    package: sub.package_name ?? sub.price_tier_label,
    next_visit: next[0]?.d ?? sub.starts_on,
    weekday: weekdayName(sub.service_weekday),
    one_time: sub.frequency === 'one_time',
    first_charge_on: sub.booking_answers?.first_charge_on ?? null,
  };
}

/**
 * Weekly visits from the start day through the paid period (at least five). Idempotent.
 *
 * A ONE-TIME JOB IS ONE VISIT. It is a `subscriptions` row with frequency 'one_time' (P16 §3), so
 * scheduling, the crew's day and the proof photo all work on the row they already work on - but
 * generating ten weekly visits for a deep clean would put a crew on a route nobody booked.
 */
async function generateVisits(client: { query: (q: string, p: unknown[]) => Promise<unknown> }, subscriptionId: string, propertyId: string, startsOn: string | Date, periodEnd: number | null, oneTime = false) {
  const start = new Date(typeof startsOn === 'string' ? `${startsOn}T12:00:00Z` : startsOn);
  const end = periodEnd ? new Date(periodEnd * 1000) : new Date(start.getTime() + 35 * 86_400_000);
  const count = oneTime ? 1 : 10;
  for (let i = 0, d = new Date(start); i < count; i++, d = new Date(d.getTime() + 7 * 86_400_000)) {
    if (!oneTime && i >= 5 && d > end) break;
    await client.query(
      `insert into visits (subscription_id, property_id, scheduled_for, state, chargeable) values ($1,$2,$3,'scheduled',false)
       on conflict do nothing`, [subscriptionId, propertyId, d.toISOString().slice(0, 10)]);
  }
}

// ---------------------------------------------------------------------------------------
// Mail, through the one send function (demo mode rewrites recipients before the network).
// ---------------------------------------------------------------------------------------

const shell = (title: string, body: string) => `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;color:#1A1A1A">
  <div style="padding:20px 0;border-bottom:1px solid #E6E1D8"><img src="${process.env.PUBLIC_SITE_URL ?? 'https://scoopdogg.net'}/brand/mark-96.png" width="40" height="40" alt="" style="vertical-align:middle;border-radius:50%"> <span style="font-family:Georgia,serif;font-size:22px;color:#143728;vertical-align:middle;margin-left:8px">Scoop Dogg</span></div>
  <h1 style="font-family:Georgia,serif;font-weight:400;font-size:28px;color:#0F2A1F;margin:28px 0 12px">${title}</h1>${body}
  <p style="color:#5B6660;font-size:13px;margin-top:32px;border-top:1px solid #E6E1D8;padding-top:16px">Scoop Dogg · (805) 869-8070 · <a href="${process.env.PUBLIC_SITE_URL ?? 'https://scoopdogg.net'}/account" style="color:#24593F">Your account</a></p></div>`;

async function sendWelcome(bookingId: string, opts: { customer: boolean } = { customer: true }) {
  const { rows } = await db().query(
    `select s.starts_on::text as starts_on, s.service_weekday, s.monthly_price_cents, s.price_cents, s.frequency,
            s.discount, s.extras, s.payment_state, s.booking_answers, s.customer_id, s.price_tier_label, c.name, c.email, c.phone,
            p.address, p.city, p.gate_code, p.access_notes, pk.name as package_name, sv.name as service_name
       from subscriptions s join customers c on c.id = s.customer_id join properties p on p.id = s.property_id
       left join packages pk on pk.id = s.package_id left join services sv on sv.slug = s.service_slug where s.id = $1`, [bookingId]);
  const b = rows[0];
  if (!b) return;
  const oneTime = b.frequency === 'one_time';
  const trialing = b.payment_state === 'trialing';
  const firstChargeOn: string | null = b.booking_answers?.first_charge_on ?? null;
  const startLabel = niceDate(b.starts_on);
  // What actually moved, from the invoice completeBooking wrote: a plan's price leaves out any
  // add-on on the first charge. Falls back to the agreed numbers if no invoice row exists.
  const { rows: inv } = await db().query(`select total_cents from invoices where subscription_id = $1 order by created_at desc limit 1`, [bookingId]);
  const paidToday = trialing ? 0 : (inv[0]?.total_cents ?? b.discount?.first_charge_cents ?? b.price_cents ?? b.monthly_price_cents ?? 0);
  // What was bought, in words, add-ons included: this line is how Josue knows what to do on the
  // visit. A one-time job has no package, so this used to print nothing.
  const added: string[] = (b.extras ?? []).map((x: { label?: string }) => x.label).filter(Boolean);
  const jobName: string = [b.package_name ?? ([b.service_name, b.price_tier_label].filter(Boolean).join(' · ') || 'One-time job'), ...added].join(' + ');
  const paidLabel = formatCents(paidToday, { forceDecimals: paidToday % 100 !== 0 });

  // LANE B SAYS THE DATE, NEVER "LATER" (P16 §5). A trial the customer cannot see is a surprise
  // charge, and a surprise charge is a chargeback with a story attached.
  const moneyRows = oneTime
    ? `<tr><td style="padding:10px 16px;color:#5B6660">Paid today</td><td style="padding:10px 16px">${formatCents(paidToday, { forceDecimals: paidToday % 100 !== 0 })}</td></tr>`
    : trialing
      ? `<tr><td style="padding:10px 16px;color:#5B6660">Paid today</td><td style="padding:10px 16px"><strong>Nothing</strong></td></tr>
         <tr><td style="padding:10px 16px;color:#5B6660">First payment</td><td style="padding:10px 16px;font-weight:600">${firstChargeOn ? niceDate(firstChargeOn) : 'after your first visit'}</td></tr>
         <tr><td style="padding:10px 16px;color:#5B6660">Then monthly</td><td style="padding:10px 16px">${formatCents(b.monthly_price_cents)}</td></tr>`
      : `<tr><td style="padding:10px 16px;color:#5B6660">Paid today</td><td style="padding:10px 16px">${formatCents(paidToday, { forceDecimals: paidToday % 100 !== 0 })}</td></tr>
         <tr><td style="padding:10px 16px;color:#5B6660">Then monthly</td><td style="padding:10px 16px">${formatCents(b.monthly_price_cents)}</td></tr>`;

  const opening = oneTime
    ? `<p style="font-size:16px;line-height:1.6">Thanks for choosing Scoop Dogg. We'll be there on <strong>${startLabel}</strong>.</p>`
    : `<p style="font-size:16px;line-height:1.6">Thanks for choosing Scoop Dogg. Your first visit is <strong>${startLabel}</strong>, and after that we'll be there every <strong>${weekdayName(b.service_weekday)}</strong>.</p>`;

  /**
   * THE ACKNOWLEDGMENT. §17602(a)(3): an acknowledgment containing the renewal terms, the
   * cancellation policy and how to cancel, "in a manner that is capable of being retained by the
   * consumer". An email is that manner; §17602(i)(1) lets it follow the order rather than precede
   * it. Until 2026-09-19 this email's entire cancellation content was one sentence about the
   * account, which is neither the terms nor the policy (R9 §3).
   *
   * THE SENTENCE IS READ BACK FROM `consents`, NOT RECOMPOSED. If it were rebuilt here it could
   * differ from what was agreed — a price moving between the booking and the send is all it
   * would take — and an acknowledgment that restates terms nobody accepted is worse than none.
   *
   * §17602(c)(1) and (d)(3): online cancellation may sit behind a login only where a route that
   * does not is also offered AND described in this acknowledgment. That is the email address,
   * and it is why it is in here rather than only on the website.
   */
  let acknowledgment = '';
  if (!oneTime) {
    const { rows: cons } = await db().query(
      `select text_shown from consents where subscription_id = $1 and kind = 'renewal' order by agreed_at desc limit 1`,
      [bookingId]);
    const agreed: string | null = cons[0]?.text_shown ?? null;
    const settings = (await loadCatalog()).settings;
    acknowledgment = acknowledgmentHtml({
      agreedSentence: agreed,
      cancelEmail: String(settings.get('business.email') ?? ''),
      phone: String(settings.get('business.phone') ?? ''),
      site: process.env.PUBLIC_SITE_URL ?? 'https://scoopdogg.net',
    });
  }

  if (opts.customer) await sendEmail({
    purpose: 'booking_welcome',
    about: { subscription_id: bookingId, customer_id: b.customer_id },
    recipients: { explicit: [b.email] },
    fromName: 'Scoop Dogg',
    subject: oneTime ? `You're booked — ${startLabel}` : `You're booked — first visit ${startLabel}`,
    html: shell(`You're booked, ${String(b.name).split(' ')[0]}.`, `
      ${opening}
      <table style="width:100%;border-collapse:collapse;background:#F3F7F4;border-radius:12px;margin:20px 0">
        <tr><td style="padding:10px 16px;color:#5B6660">${oneTime ? 'Job' : 'Plan'}</td><td style="padding:10px 16px;font-weight:600">${jobName}</td></tr>
        <tr><td style="padding:10px 16px;color:#5B6660">Address</td><td style="padding:10px 16px">${b.address}, ${b.city}</td></tr>
        ${moneyRows}
      </table>
      ${oneTime ? '' : '<p style="font-size:16px;line-height:1.6">You can skip a week, pause or cancel anytime from your account.</p>'}
      ${acknowledgment}
      <p><a href="${process.env.PUBLIC_SITE_URL ?? 'https://scoopdogg.net'}/account" style="display:inline-block;background:#F4A024;color:#0F2A1F;font-weight:600;padding:12px 20px;border-radius:10px;text-decoration:none">Go to your account</a></p>`),
  });
  await notifyOwner('booking_owner',
    trialing ? `New customer, card saved: ${b.name} — ${jobName}` : `${paidLabel} paid: ${b.name} — ${jobName}`,
    { name: b.name, email: b.email, phone: b.phone, address: b.address, city: b.city, gate_code: b.gate_code, access_notes: b.access_notes } as BookingInput, null, startLabel,
    trialing ? `Card saved, nothing charged yet. First payment ${firstChargeOn ? niceDate(firstChargeOn) : 'after visit one'}.`
             : oneTime ? `Paid online: ${paidLabel}. One-time job, on your schedule for ${startLabel}.` : `Paid online: ${paidLabel}, the first month. Visits are on your schedule from ${startLabel}.`,
    { job: jobName, paid: trialing ? null : paidLabel, subscriptionId: bookingId, customerId: b.customer_id });
}

/**
 * A checkout nobody finished. Stripe's session dies within a day; the row used to stay
 * `deposit_pending` for ever, on the customer list as "waiting on a card". Online bookings only: an
 * invite or a quote has a person behind it and its own ending. Stripe is asked first, because a paid
 * checkout whose webhook and return page both failed is a customer who is owed the visit.
 */
export async function expireAbandonedCheckouts(q: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> } = db()) {
  const { rows } = await q.query(
    `select id, livemode, account_id, booking_answers->>'checkout_session' as checkout_session from subscriptions
      where state = 'deposit_pending' and source = 'online' and created_at < now() - interval '3 days'
        and not exists (select 1 from quotes q where q.subscription_id = subscriptions.id)
        and not exists (select 1 from customer_invites i where i.subscription_id = subscriptions.id)`);
  let expired = 0, recovered = 0;
  for (const r of rows) {
    if (r.checkout_session && r.account_id) {
      try {
        const { session } = await paidSession(r, r.checkout_session);
        if (session.status === 'complete') { await completeBooking(r.id, r.checkout_session, null); recovered += 1; continue; }
      } catch (e) { safeError('booking:expiry_check', e); continue; } // Unknown is not abandoned: ask again tomorrow.
    }
    await q.query(`update subscriptions set state = 'cancelled', cancelled_at = now(), cancel_reason = 'checkout not finished', updated_at = now() where id = $1 and state = 'deposit_pending'`, [r.id]);
    await appendEvent(q as never, { subjectKind: 'subscription', subjectId: r.id, type: 'subscription.cancelled', from: 'deposit_pending', to: 'cancelled', actorKind: 'system', payload: { reason: 'checkout not finished' } });
    expired += 1;
  }
  return { expired, recovered };
}

/**
 * A paid booking whose mail never went: a crash between the commit and the send, or the provider
 * down for the whole of it. The daily run sends it, so a miss is a late email and not a silence.
 * Live bookings from the last three days only, and each person gets only the mail they have not had:
 * Josue's notice failing must not send the customer "You're booked" again every morning.
 */
export async function sendMissedBookingNotices(q: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> } = db()) {
  const { rows } = await q.query(
    `select s.id,
            not exists (select 1 from outbox o where o.purpose = 'booking_welcome' and o.state <> 'failed' and o.payload->>'subscription_id' = s.id::text) as customer_missed
       from subscriptions s
      where s.livemode and s.state in ('active', 'completed') and s.activated_at > now() - interval '3 days' and s.activated_at < now() - interval '10 minutes'
        and exists (select 1 from events e where e.subject_kind = 'subscription' and e.subject_id = s.id
                     and e.event_type in ('onetime.charged', 'booking.trial_started', 'subscription.activated'))
        and not exists (select 1 from outbox o where o.purpose = 'booking_owner' and o.state <> 'failed'
                         and o.payload->>'subscription_id' = s.id::text)`);
  for (const r of rows) await sendWelcome(r.id, { customer: r.customer_missed });
  return { sent: rows.length };
}

async function notifyOwner(purpose: 'booking_owner' | 'waitlist_owner', subject: string, input: Partial<BookingInput>, quote: Priced['quote'] | null, startLabel: string | null, note: string,
  paid?: { job: string; paid: string | null; subscriptionId: string; customerId: string }) {
  const row = (k: string, v: unknown) => (v ? `<tr><td style="padding:6px 12px;color:#5B6660">${k}</td><td style="padding:6px 12px;font-weight:600">${String(v).replace(/</g, '&lt;')}</td></tr>` : '');
  await sendEmail({
    purpose,
    ...(paid ? { about: { subscription_id: paid.subscriptionId, customer_id: paid.customerId } } : {}),
    recipients: { settingKey: 'notify.lead_recipients' },
    ccSettingKey: 'notify.lead_cc',
    fromName: 'Scoop Dogg Bookings',
    replyTo: input.email,
    subject,
    html: shell(subject, `<p style="font-size:15px">${note}</p><table style="width:100%;border-collapse:collapse;background:#FAF8F5">
      ${row('Name', input.name)}${row('Phone', input.phone)}${row('Email', input.email)}${row('Address', [input.address, input.city].filter(Boolean).join(', '))}
      ${paid ? row('Job', paid.job) + row('Paid', paid.paid) : ''}
      ${quote && quote.ok ? row('Plan', quote.lines.filter((l) => l.kind !== 'discount').map((l) => l.label).join(' + ')) + row('First charge', formatCents(quote.firstChargeCents)) : ''}${row('Starts', startLabel)}
      ${row('Gate code', input.gate_code)}${row('Notes', input.access_notes)}${row('Last cleaned', input.last_cleaned)}</table>`),
  }).catch(() => undefined);
  // And the business's AI employee, in the envelope it asked for (server/lib/employee.ts). Never costs the booking.
  const waitlist = purpose === 'waitlist_owner';
  const plan = quote && quote.ok ? quote.package.name : '';
  await tellEmployee(waitlist ? 'waitlist' : 'booking', {
    name: input.name, phone: input.phone, email: input.email, town: input.city, postal_code: input.postal_code,
    address: input.address, package_id: input.package_id, gate_code: input.gate_code, access_notes: input.access_notes,
    source_page: '/book',
    what_they_want: waitlist
      ? `Wants to be told when a route reaches ${[input.address, input.city].filter(Boolean).join(', ')}.`
      : [plan, startLabel && `starting ${startLabel}`, input.access_notes && `Access: ${input.access_notes}`].filter(Boolean).join(', ') || note,
  }, { ...input, gate_code: input.gate_code ? '(given)' : '' }, input.source === 'gate');
}

export async function joinWaitlist(body: Record<string, unknown>) {
  const name = str(body.name, 120) || 'Waitlist';
  const email = str(body.email, 200).toLowerCase();
  const phone = normPhone(str(body.phone, 40));
  const address = str(body.address, 300);
  const city = str(body.city, 80) || 'Outside current routes';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BookingError('email', 'Please enter a valid email address.');
  const { rows } = await db().query(
    `insert into leads (id, name, phone, email, address, city, service_slug, notes, source_page, status, created_at)
     values (gen_random_uuid(),$1,$2,$3,$4,$5,'weekly-pooper-scooper-service','WAITLIST: outside current service days or cities','/book','new',now()) returning id`,
    [name, phone || 'not given', email, address, city]);
  await appendEvent(db(), { subjectKind: 'waitlist', subjectId: rows[0].id, type: 'waitlist.joined', actorKind: 'customer', payload: { city } });
  await notifyOwner('waitlist_owner', `Waitlist: ${city}`, { name, email, phone, address, city }, null, null,
    'Someone outside the current routes wants service. This is where to open next.');
  return { ok: true };
}
