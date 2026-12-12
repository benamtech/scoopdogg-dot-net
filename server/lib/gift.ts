/**
 * A gift: one month of weekly scooping, bought by one person for another.
 *
 * THE SHAPE IS A SUBSCRIPTION ROW ON PURPOSE. A gift is four weekly visits at the package's
 * published `monthly_price_cents`, so it has the same schedule, the same price snapshot and the
 * same completion path as a plan somebody bought for themselves. It is `state='draft'` until
 * Stripe says the money arrived; server/lib/gift-complete.ts moves it to active and generates
 * the visits. No new table, and no second definition of what a month of scooping is.
 *
 * THE VISIT DAY IS THE AREA'S, NOT MONDAY'S. The giver picks the week (`start_week`, its Monday);
 * the first visit is the recipient area's first service weekday in that week, and `starts_on` is
 * that date. `service_weekday` is written from it, so the row, the visits and the receipt all
 * name the day the route actually runs (F3).
 *
 * THE RECIPIENT IS A CUSTOMER SHELL. The giver does not know the recipient's phone number, and
 * `customers.phone` is NOT NULL with a live unique index. A synthetic `gift:<uuid>` is the only
 * honest value: it is unique, it cannot collide with a real number, and it is obvious to anyone
 * reading the row that this customer has not given us a phone. The giver's name and email go in
 * `notes`, where the crew and Josue will look. `email` is NULL because we have no mailbox for the
 * recipient and inventing one would be a fact nobody established (the same reason num_dogs is
 * NULL on the property).
 *
 * ONE STRIPE CALL. `chargeOnce()` in server/lib/money.ts is the only door, and this file only
 * decides what is being sold. The amount is the package row's `monthly_price_cents`, never a
 * number typed here and never a browser-supplied total.
 */
import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import { appendEvent } from './events.js';
import { loadCatalog, type ServerCatalog } from './catalog-db.js';
import { resolveZip } from './funnel.js';
import { resolve, type StripeMode } from './stripe.js';
import { chargeOnce } from './money.js';
import { stripeCustomer } from './booking.js';
import {
  giftLabel, giftRequestMatches, giftSaleOpen, giftVisitDate, GIFT_PACKAGE_SERVICE, type GiftInput,
} from '../../src/shared/gift.js';

export type GiftResult =
  | { ok: true; url: string; bookingId: string }
  | { ok: false; error: string; field?: string; status?: number };

export type GiftOptions = {
  base: string;
  mode: StripeMode;
  /** From src/shared/attribution.ts. Stored on the row and copied onto the Checkout metadata. */
  attribution: Record<string, string>;
};

type GiftPackage = { id: string; slug: string; short_label: string; monthly_price_cents: number };

const addDays = (iso: string, days: number) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const todayPacific = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());

/** A Stripe retrieve that failed because the session is gone, not because Stripe hiccuped. */
export const isMissingResource = (e: unknown) => {
  const err = e as { code?: string; statusCode?: number };
  return err?.code === 'resource_missing' || err?.statusCode === 404;
};

/**
 * Create the gift, or hand back the Checkout it already created.
 *
 * ONE GIVER, ONE KEY, ONE ROW. Two parallel POSTs (a double-click, a retry racing the first
 * request) both passed a plain lookup and wrote two subscription shells; the orphan then poisoned
 * every later retry with Stripe's reused-key error for 23 hours (F6a). The lookup and the insert
 * now run inside one transaction under `pg_advisory_xact_lock` on the browser's key, so exactly
 * one request writes the row.
 *
 * THE SECOND REQUEST WAITS FOR THE FIRST'S SESSION. The lock is released at commit, before
 * Stripe is called, so a request that finds a fresh draft with no `checkout_session` waits up to
 * five seconds for it (the first request is almost certainly writing it) and returns that URL.
 * Only if it never appears — the first request died between commit and Stripe — does the second
 * mint the session itself. The lock is never held across a network call: a three-connection pool
 * would otherwise stall under three concurrent gifts.
 *
 * THE LOOKUP IS STILL FIRST, and the lock does not change the rules below it: a retry finds the
 * same row and the same open session even if the package was retired or the ZIP stopped being
 * served in the minute between the two requests.
 */
export async function createGift(input: GiftInput, opts: GiftOptions): Promise<GiftResult> {
  // The catalog and the sale window are read before the transaction: they are pool queries, and
  // nothing below depends on them changing under it.
  const catalog = await loadCatalog();
  const sale = giftSaleOpen({
    enabled: catalog.settings.get('gift.enabled'),
    endsOn: catalog.settings.get('gift.ends_on'),
    today: todayPacific(),
  });
  return createGiftLocked(db(), input, opts, catalog, sale);
}

/** Anything that can run a query: the pool here, a pooled client inside the insert transaction. */
type Query = { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> };

type GiftPriorRow = {
  id: string;
  state: string;
  customer_id: string;
  package_id: string | null;
  price_tier_label: string | null;
  monthly_price_cents: number | null;
  stripe_customer_id: string | null;
  created_at: string | Date;
  booking_answers: {
    checkout_session?: unknown;
    checkout_attempts?: unknown;
    gift?: Record<string, unknown>;
  } | null;
};

/** The row a browser key already wrote, if any. Three callers: before the lock, under it, and
 *  while waiting for a parallel request's session. */
async function giftByKey(q: Query, key: string): Promise<GiftPriorRow | undefined> {
  const { rows } = await q.query(
    `select id, state, customer_id, package_id, package_version, price_tier_label,
            monthly_price_cents, stripe_customer_id, created_at, booking_answers
       from subscriptions
      where booking_answers->>'idempotency_key' = $1
        and booking_answers->'gift' is not null
        and created_at > now() - interval '23 hours'
      order by created_at desc limit 1`, [key]);
  return rows[0] as GiftPriorRow | undefined;
}

async function createGiftLocked(
  q: Query,
  input: GiftInput,
  opts: GiftOptions,
  catalog: ServerCatalog,
  sale: { open: boolean; message?: string },
): Promise<GiftResult> {
  const closed: GiftResult = { ok: false, error: sale.message ?? 'The December gift is not on sale right now.', status: 409 };

  const prior = await giftByKey(q, input.idempotency_key);
  if (prior) return existingGift(q, prior, input, opts, sale, closed);
  if (!sale.open) return closed;

  const pkg = catalog.packages.find((p) => p.id === input.package_id);
  if (!pkg || pkg.service_slug !== GIFT_PACKAGE_SERVICE || pkg.monthly_price_cents <= 0) {
    return { ok: false, error: 'That package is not available as a gift. Please choose again.', field: 'package_id', status: 400 };
  }

  const zip = await resolveZip(input.postal_code);
  if (!zip.known || !zip.served) {
    return {
      ok: false,
      error: zip.known
        ? `We're not on a route in ${zip.postal_code} yet, so we can't deliver a gift there.`
        : `We don't recognise ${zip.postal_code}. Please check the ZIP code.`,
      field: 'postal_code',
      status: 422,
    };
  }

  /**
   * THE FIRST VISIT IS THE AREA'S ROUTE DAY. The giver chose the week; the crew runs Ventura on
   * Tuesday and Thursday, so the gift opens on the Tuesday. Same rule and same fallback as the
   * booking engine (`startDates`), and the capacity check is the booking's too: a day already at
   * `schedule.day_capacity` cannot take four more weeks of promise.
   */
  const area = catalog.areas.find((a) => a.slug === zip.area_slug);
  const serviceDays = (catalog.settings.get('schedule.service_days') as number[] | undefined) ?? [0, 1, 2, 3, 4, 5, 6];
  const firstVisit = giftVisitDate(input.start_week, area?.service_weekdays ?? [], serviceDays);
  const serviceWeekday = new Date(`${firstVisit}T00:00:00Z`).getUTCDay();
  const capacity = Number(catalog.settings.get('schedule.day_capacity') ?? 20);
  const { rows: [counted] } = await q.query(
    `select count(*)::int as n from visits
      where scheduled_for = $1 and state not in ('cancelled','skipped')`, [firstVisit]);
  if (Number((counted as { n?: number } | undefined)?.n ?? 0) >= capacity) {
    return { ok: false, error: 'That week is full. Please pick another.', field: 'start_week', status: 409 };
  }

  /**
   * The row goes in BEFORE Stripe is called, in one transaction, so a payment that succeeds while
   * the tab is closing still has something to land on (the webhook and the return page both
   * complete it, idempotently). A Stripe failure after this commit leaves a draft the next retry
   * with the same key can finish, not an orphan customer with no gift.
   */
  let bookingId: string, customerId: string;
  const client = await db().connect();
  try {
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', [`gift:${input.idempotency_key}`]);
    // Re-read under the lock: a parallel request may have committed between our first lookup
    // and here. Its row is the answer, and its session is what the caller gets.
    const raced = await giftByKey(client, input.idempotency_key);
    if (raced) {
      await client.query('commit');
      return existingGift(q, raced, input, opts, sale, closed);
    }
    const { rows: customer } = await client.query(
      `insert into customers (name, phone, email, preferred_payment, notes)
       values ($1, $2, null, 'card', $3) returning id`,
      [
        input.recipient_name,
        // Synthetic and unique: the schema's phone is NOT NULL UNIQUE and a giver does not know
        // the recipient's number. The prefix makes it unmistakable in the admin.
        `gift:${randomUUID()}`,
        `Gift from ${input.giver_name} (${input.giver_email})`,
      ]);
    customerId = customer[0].id;

    const { rows: property } = await client.query(
      // num_dogs is NULL: the giver told us a package ("2 dogs") but not a dog count, and a 1
      // written to satisfy a constraint would be a fact nobody established (migration 019).
      `insert into properties (customer_id, address, city, postal_code, num_dogs)
       values ($1, $2, $3, $4, null) returning id`,
      [customerId, input.address, input.city, zip.postal_code]);

    const answers = {
      idempotency_key: input.idempotency_key,
      attribution: opts.attribution,
      gift: {
        giver_name: input.giver_name,
        giver_email: input.giver_email,
        recipient_name: input.recipient_name,
        recipient_address: input.address,
        recipient_city: input.city,
        recipient_zip: zip.postal_code,
        message: input.message,
        start_week: input.start_week,
        first_visit: firstVisit,
        service_weekday: serviceWeekday,
        package_slug: pkg.slug,
        package_label: pkg.short_label,
        monthly_cents: pkg.monthly_price_cents,
        // Four weekly visits end three weeks after the first; the follow-up lands a week after
        // the last visit, when the recipient has had the whole month and may want to keep going.
        follow_up_on: addDays(firstVisit, 28),
      },
    };

    const { rows: sub } = await client.query(
      `insert into subscriptions (customer_id, property_id, service_slug, state, price_cents, price_tier_label,
                                  priced_at, frequency, service_weekday, starts_on, package_id, package_version,
                                  monthly_price_cents, livemode, area_slug, extras, booking_answers, source, payment_state)
       values ($1,$2,$3,'draft',$4,$5,now(),'weekly',$6,$7,$8,$9,$10,$11,$12,'[]'::jsonb,$13::jsonb,'online','none')
       returning id`,
      [customerId, property[0].id, GIFT_PACKAGE_SERVICE, pkg.monthly_price_cents, pkg.short_label,
       serviceWeekday, firstVisit, pkg.id, pkg.version, pkg.monthly_price_cents, opts.mode === 'live', zip.area_slug,
       JSON.stringify(answers)]);
    bookingId = sub[0].id;

    await appendEvent(client as never, {
      subjectKind: 'subscription', subjectId: bookingId, type: 'gift.created', to: 'draft',
      actorKind: 'customer', actorId: customerId,
      payload: {
        package: pkg.slug, service: GIFT_PACKAGE_SERVICE, monthly_cents: pkg.monthly_price_cents,
        starts_on: firstVisit, start_week: input.start_week, service_weekday: serviceWeekday,
        recipient_zip: zip.postal_code, giver_email: input.giver_email,
      },
    });
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  return startCheckout({
    ...opts,
    input,
    pkg: { id: pkg.id, slug: pkg.slug, short_label: pkg.short_label, monthly_price_cents: pkg.monthly_price_cents },
    zip: zip.postal_code,
    bookingId,
    customerId,
    amountCents: pkg.monthly_price_cents,
    stripeCustomerId: null,
    attempt: 1,
  });
}

/**
 * The row this key already wrote: the same Checkout, the return page, or the frozen row charged
 * again after its session expired.
 */
async function existingGift(
  q: Query,
  row: GiftPriorRow,
  input: GiftInput,
  opts: GiftOptions,
  sale: { open: boolean; message?: string },
  closed: GiftResult,
): Promise<GiftResult> {
  const thanks = (giftId: string, sessionId?: string | null) =>
    `${opts.base}/gift/thanks?gift=${giftId}${sessionId ? `&session_id=${sessionId}` : ''}`;

  /**
   * THE SAME KEY MUST DESCRIBE THE SAME GIFT. A dropped response followed by an edit (another
   * plan, another recipient, another week) reuses the key the form minted at mount; handing
   * back the first Checkout would charge for the old choice and silently drop the new one
   * (F6b). The giver is told to start again, and a reload mints a new key.
   */
  if (!giftRequestMatches(row.booking_answers?.gift, input, row.package_id)) {
    return {
      ok: false,
      error: 'This gift was already started with different details. Refresh the page to start a new gift.',
      status: 409,
    };
  }

  // A parallel submit that committed the row is still writing the session. Wait for it rather
  // than minting a second one under the same Stripe key (which Stripe answers 409 to while the
  // first is in flight). Only a fresh row is worth waiting on.
  let current = row;
  if (current.state === 'draft' && !current.booking_answers?.checkout_session
      && Date.now() - new Date(current.created_at).getTime() < 60_000) {
    for (let i = 0; i < 10 && !current.booking_answers?.checkout_session; i++) {
      const { promise, resolve: wake } = Promise.withResolvers<void>();
      setTimeout(wake, 500);
      await promise;
      const fresh = await giftByKey(q, input.idempotency_key);
      if (!fresh) break;
      current = fresh;
    }
  }

  const answers = current.booking_answers ?? {};
  if (answers.checkout_session) {
    const { stripe, account } = await resolve(opts.mode);
    /**
     * ONLY A MISSING SESSION IS AN EXPIRED ONE. `catch(() => null)` used to read a rate limit,
     * a timeout or a 5xx as "gone" and mint a second open session with a new Stripe key while
     * the first still worked; paying both recorded one payment and refunded nothing (F6c).
     * Anything else is rethrown and the giver sees "try again".
     */
    const session = await stripe.checkout.sessions
      .retrieve(String(answers.checkout_session), {}, { stripeAccount: account })
      .catch((e: unknown) => {
        if (isMissingResource(e)) return null;
        throw e;
      });
    if (session?.status === 'open' && session.url) {
      return { ok: true, url: session.url, bookingId: current.id };
    }
    /**
     * A PAID GIFT MUST NEVER BECOME A SECOND CHECKOUT. A double-submit whose first request
     * already took the money finds this row with a complete session; creating another one
     * would put a second charge in front of the same giver. The return page is the answer,
     * and it is the same page the first tab was sent to.
     */
    if (session?.status === 'complete') {
      return { ok: true, url: thanks(current.id, session.id), bookingId: current.id };
    }
  }
  // The webhook may already have moved the row without the session lookup above succeeding.
  if (current.state !== 'draft') {
    return { ok: true, url: thanks(current.id, String(answers.checkout_session ?? '') || null), bookingId: current.id };
  }
  // The Checkout expired and the row is still a draft. A closed sale sells nothing, including
  // a frozen row a stale tab is retrying.
  if (!sale.open) return closed;
  /**
   * The Checkout expired and the row is still a draft. Charge the FROZEN row, not today's
   * catalog: the package and the price were agreed together, and a published price that moved
   * since then must not change what this giver is charged. The answers also carry the recipient
   * ZIP that was already proved served.
   */
  const gift = answers.gift ?? {};
  const frozen: GiftPackage = {
    id: String(current.package_id ?? input.package_id),
    slug: String(gift.package_slug ?? ''),
    short_label: String(gift.package_label ?? current.price_tier_label ?? ''),
    monthly_price_cents: Number(current.monthly_price_cents ?? 0),
  };
  return startCheckout({
    ...opts,
    input,
    pkg: frozen,
    zip: String(gift.recipient_zip ?? input.postal_code),
    bookingId: current.id,
    customerId: current.customer_id,
    amountCents: frozen.monthly_price_cents,
    stripeCustomerId: current.stripe_customer_id ?? null,
    attempt: Number(answers.checkout_attempts ?? 0) + 1,
  });
}

type CheckoutArgs = GiftOptions & {
  input: GiftInput;
  pkg: GiftPackage;
  zip: string;
  bookingId: string;
  customerId: string;
  amountCents: number;
  stripeCustomerId: string | null;
  attempt: number;
};

async function startCheckout(a: CheckoutArgs): Promise<GiftResult> {
  const { stripe, account } = await resolve(a.mode);
  const stripeCustomerId = a.stripeCustomerId ?? await stripeCustomer(stripe, account, a.mode, a.customerId, {
    name: a.input.recipient_name,
    // Undefined on purpose: the local row's `gift:<uuid>` phone is not a phone number and the
    // recipient has no email we know of. Stripe gets a name and an address, nothing invented.
    email: undefined,
    phone: undefined,
    address: a.input.address,
    postal_code: a.zip,
  } as never);

  /**
   * `gift-<key>` on the first attempt, exactly as the contract says. A retry after the first
   * Checkout expired needs a NEW Stripe idempotency key, because Stripe replays the old response
   * for 24 hours and that response has no URL. The attempt counter lives on the row, so a
   * retried POST creates one replacement session rather than a fresh one every click.
   */
  const idempotencyKey = a.attempt <= 1
    ? `gift-${a.input.idempotency_key}`
    : `gift-${a.input.idempotency_key}-${a.attempt}`;

  const session = await chargeOnce({
    mode: a.mode,
    customerId: stripeCustomerId,
    amountCents: a.amountCents,
    lineItems: [{
      quantity: 1,
      price_data: {
        currency: 'usd',
        unit_amount: a.amountCents,
        product_data: { name: giftLabel(a.pkg) },
      },
    }],
    metadata: {
      gift: '1',
      booking_id: a.bookingId,
      package_slug: a.pkg.slug,
      recipient_name: a.input.recipient_name,
      recipient_zip: a.zip,
      ...a.attribution,
    },
    submitMessage: 'The note goes to the giver; the recipient gets the yard.',
    successUrl: `${a.base}/gift/thanks?session_id={CHECKOUT_SESSION_ID}&gift=${a.bookingId}`,
    cancelUrl: `${a.base}/gift?canceled=1`,
    idempotencyKey,
  });
  if (!session.url) throw new Error('gift_checkout_without_url');

  await db().query(
    `update subscriptions
        set stripe_customer_id = $2, account_id = $3, payment_state = 'pending',
            booking_answers = booking_answers || jsonb_build_object(
              'checkout_session', $4::text, 'checkout_url', $5::text, 'checkout_attempts', $6::int),
            updated_at = now()
      where id = $1`,
    [a.bookingId, stripeCustomerId, account, session.id, session.url, a.attempt]);

  return { ok: true, url: session.url, bookingId: a.bookingId };
}

export type GiftReceipt = {
  price_cents: number;
  /** The actual first visit, `subscriptions.starts_on` (the area's route day in the chosen week). */
  first_visit: string;
  /** The Monday of the week the giver chose. */
  start_week: string;
  package_name: string | null;
  checkout_session: string | null;
  gift: {
    giver_name?: string;
    recipient_name?: string;
    message?: string;
    package_label?: string;
  } | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The receipt `/gift/thanks` renders, read by the page's id + session capability.
 *
 * THE URL IS THE CAPABILITY. Both values must match the row's own `booking_answers.checkout_session`,
 * so a guessed id shows the generic thank-you. This lives here rather than in the .astro file for
 * two reasons: a page that imports the database is a page a gate cannot price-scan (F5), and the
 * date arithmetic (`starts_on` is the area's route day, not the chosen Monday) belongs beside the
 * code that wrote it.
 */
export async function giftReceipt(giftId: string, sessionId: string): Promise<GiftReceipt | null> {
  if (!sessionId || !UUID.test(giftId)) return null;
  try {
    const { rows } = await db().query(
      `select s.price_cents, to_char(s.starts_on, 'YYYY-MM-DD') as first_visit,
              coalesce(s.booking_answers->'gift'->>'start_week', to_char(s.starts_on, 'YYYY-MM-DD')) as start_week,
              coalesce(p.name, s.booking_answers->'gift'->>'package_label') as package_name,
              s.booking_answers->>'checkout_session' as checkout_session,
              s.booking_answers->'gift' as gift
         from subscriptions s left join packages p on p.id = s.package_id
        where s.id = $1`, [giftId]);
    const row = rows[0] as GiftReceipt | undefined;
    // The URL is the capability: both the gift id and the Stripe session id it was created with.
    return row && row.checkout_session === sessionId ? row : null;
  } catch {
    // A receipt that cannot be read is still a thank-you. The email is the record of the payment.
    return null;
  }
}
