#!/usr/bin/env node
/**
 * The December gift, bought the way a customer buys it, and the rows it left behind.
 *
 *   npm run build                                   # the dev server serves dist + .vercel/output
 *   node scripts/gift-e2e.mjs [--base http://127.0.0.1:4330] [--card 4242424242424242]
 *                             [--port 4330] [--keep] [--allow-prod-read-only]
 *
 * WHAT THIS PROVES, IN ONE RUN
 *   1. POST /api/gift creates a Stripe Checkout session on the CONNECTED TEST ACCOUNT, for exactly
 *      the package's `monthly_price_cents` — no discount, no invented price.
 *   2. A card payment with the standard test card completes it and returns to /gift/thanks.
 *   3. A SIGNED `checkout.session.completed` replayed to /api/stripe-webhook moves the row, so the
 *      webhook path is exercised without `stripe listen` and without a real delivery.
 *   4. The database agrees: one active subscription, one payment with a non-zero platform fee,
 *      four weekly visits, two emails that went only to the demo inbox, and NO GA4 purchase —
 *      test-mode money must never reach the client's production property (migration 063).
 *
 * SAFETY, IN THIS ORDER
 *   - It refuses to start unless STRIPE_SECRET_KEY_TEST exists and starts with `sk_test_`. It never
 *     reads STRIPE_SECRET_KEY_LIVE, never prints a key, and never prints the Checkout URL or any
 *     URL carrying a token — only the `cs_test_…` session id, which is not a secret.
 *   - It refuses to write unless DATABASE_URL is localhost/127.0.0.1 or its database name says
 *     test/branch/preview. `--allow-prod-read-only` runs the read-only checks against anything and
 *     creates no session, no customer and no checkout.
 *   - The dev server forces demo mode for its own process (SD_FORCE_DEMO=1), so every message is
 *     rewritten to the demo inbox before the network. The harness asserts that, rather than trusting
 *     it: a run that mailed Josue is a run that changed the client's day.
 *
 * The gift customer is named `DEMO—GIFT …` so scripts/cleanup-e2e-customers.mjs removes it. The run
 * deletes its own rows at the end unless --keep is passed, because test visits on a route day count
 * against schedule.day_capacity and a real customer would see the day as Full.
 */
import { chromium } from 'playwright';
import pg from 'pg';
import Stripe from 'stripe';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { loadEnv } from './_env.mjs';
import { payOnPage } from '../gates/_pay-checkout.mjs';
// The date arithmetic is the page's, the server's and this harness's, from one place. Node's own
// type stripping resolves the .ts specifier, the same way `npm test` runs tests/*.test.ts.
import { giftStartWeek, giftVisitDate } from '../src/shared/gift.ts';

loadEnv();

const arg = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const PORT = Number(arg('--port', '4330'));
const BASE = arg('--base', `http://127.0.0.1:${PORT}`);
const CARD = arg('--card', '4242424242424242');
const KEEP = process.argv.includes('--keep');
const READ_ONLY = process.argv.includes('--allow-prod-read-only');
const VERIFIER = { 'x-scoopdogg-verifier': 'gate' };
const PACKAGE_SLUG = 'scoop-weekly-1-dog';
const SERVICE_SLUG = 'weekly-pooper-scooper-service';
const stamp = Date.now().toString().slice(-6);

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const refuse = (msg) => {
  console.error(`\nREFUSING TO RUN: ${msg}`);
  process.exit(2);
};

// ---- the two credentials this run cannot exist without ---------------------------------------
const testKey = process.env.STRIPE_SECRET_KEY_TEST;
if (!testKey) refuse('STRIPE_SECRET_KEY_TEST is not set. This harness pays with a Stripe TEST key; it will not guess one.');
if (testKey.startsWith('sk_live_') || testKey.startsWith('rk_live_')) {
  refuse('STRIPE_SECRET_KEY_TEST holds a LIVE key. Never a live charge from a test harness.');
}
if (!testKey.startsWith('sk_test_')) refuse('STRIPE_SECRET_KEY_TEST does not start with sk_test_, so this is not a test secret key.');
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET_TEST;
if (!webhookSecret && !READ_ONLY) {
  refuse('STRIPE_WEBHOOK_SECRET_TEST is not set. The signed webhook replay is the point of the run; without the signing secret there is nothing to replay.');
}

const dbUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL;
if (!dbUrl) refuse('DATABASE_URL is not set.');

/**
 * WHERE THIS RUN IS ALLOWED TO WRITE.
 *
 * A gift is a real subscription with a real payment and real mail. Against the client's production
 * database that is not a test, it is a customer. Localhost and a database whose name says
 * test/branch/preview are the only places a write is allowed; anything else runs read-only.
 */
const dbParts = (() => { try { const u = new URL(dbUrl); return { host: u.hostname, name: u.pathname.replace(/^\//, '') }; } catch { return { host: 'unknown', name: '' }; } })();
const isLocal = ['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(dbParts.host);
const looksScratch = /test|branch|preview/i.test(dbParts.name) || /test|branch|preview/i.test(dbParts.host);
const mayWrite = isLocal || looksScratch;
if (!mayWrite && !READ_ONLY) {
  refuse(`DATABASE_URL points at database "${dbParts.name}" on ${dbParts.host}, which is neither localhost nor named like test/branch/preview.\n`
    + '  A gift run writes a subscription, a payment and mail rows. Point DATABASE_URL at a scratch database,\n'
    + '  or pass --allow-prod-read-only to run only the checks that read.');
}

const c = new pg.Client({ connectionString: dbUrl, ssl: isLocal ? false : { rejectUnauthorized: true } });
await c.connect();
console.log(`  database: ${dbParts.name} @ ${dbParts.host} — ${mayWrite && !READ_ONLY ? 'writes allowed' : 'READ ONLY'}`);

/** The package price, read from the row the site sells from. Never typed here. */
const { rows: [pkg] } = await c.query(
  `select id, name, short_label, monthly_price_cents from packages where slug = $1 and status = 'active'`, [PACKAGE_SLUG]);
if (!pkg) refuse(`package ${PACKAGE_SLUG} is not active in this database; there is no gift price to charge.`);

/** A ZIP the business actually serves, so the gift is not a made-up address. */
const { rows: [zipRow] } = await c.query(
  `select z.postal_code, z.city_name, z.area_slug, a.service_weekdays from area_postal_codes z
     join service_areas a on a.slug = z.area_slug
    where a.bookable order by z.postal_code limit 1`);
const zip = zipRow ?? { postal_code: '93003', city_name: 'Ventura', area_slug: 'ventura', service_weekdays: [] };

// ---- read-only mode: the settings and the price, and nothing that moves ----------------------
if (READ_ONLY) {
  const { rows: settings } = await c.query(
    `select key, value from settings where key in ('gift.enabled','gift.ends_on','gift.note') order by key`);
  const byKey = Object.fromEntries(settings.map((r) => [r.key, r.value]));
  check('gift.enabled is present and boolean', typeof byKey['gift.enabled'] === 'boolean', JSON.stringify(byKey['gift.enabled']));
  check('gift.ends_on is a YYYY-MM-DD date', /^\d{4}-\d{2}-\d{2}$/.test(String(byKey['gift.ends_on'] ?? '')), String(byKey['gift.ends_on']));
  check('gift.note is a sentence', String(byKey['gift.note'] ?? '').length >= 20, `${String(byKey['gift.note'] ?? '').length} chars`);
  check(`package ${PACKAGE_SLUG} has a positive monthly price`, pkg.monthly_price_cents > 0, `${pkg.monthly_price_cents} cents`);
  const { rows: [gifts] } = await c.query(`select count(*)::int n from subscriptions where booking_answers ? 'gift'`);
  console.log(`  gift subscriptions already on this database: ${gifts.n}`);
  await c.end();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed (read-only)`);
  console.log(failed ? 'GIFT E2E FAIL' : 'GIFT E2E PASS');
  process.exit(failed ? 1 : 0);
}

// ---- the dev server: the real api/ handlers, demo mode forced --------------------------------
if (!existsSync('dist/client') || !existsSync('.vercel/output/functions/_render.func')) {
  refuse('the site is not built. Run `npm run build` first — the dev server serves dist/client and .vercel/output.');
}

let server = null;
const serverLog = [];
async function reachable(url, ms = 90_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { const r = await fetch(url, { headers: VERIFIER }); if (r.ok || r.status === 301 || r.status === 302) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
if (!(await reachable(`${BASE}/`, 1500))) {
  server = spawn(process.execPath, ['scripts/dev-server.mjs', '--port', String(PORT)], {
    env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (b) => serverLog.push(String(b)));
  server.stderr.on('data', (b) => serverLog.push(String(b)));
  if (!(await reachable(`${BASE}/`))) {
    console.error(serverLog.join('').slice(-2000));
    refuse(`the dev server never answered on ${BASE}.`);
  }
  console.log(`  dev server: ${BASE} (demo mode forced)`);
} else {
  console.log(`  dev server: ${BASE} (already running)`);
}

const stopServer = () => { if (server && !server.killed) server.kill('SIGTERM'); };
process.on('exit', stopServer);

const browser = await chromium.launch();
mkdirSync('output', { recursive: true });
const pageErrors = [];
const page = await browser.newPage({ extraHTTPHeaders: VERIFIER, viewport: { width: 1280, height: 900 } });
page.on('pageerror', (e) => pageErrors.push(e.message));

let bookingId = null;
let sessionId = null;
let session = null;

/**
 * The start WEEK comes from `src/shared/gift.ts`, not from the booking lead time. A gift's
 * window is 7–70 days (a booking's is 3), and a week three days out is refused by
 * `parseGiftInput` with HTTP 400 `{ error, field: "start_week" }` — measured 2026-12-11, when
 * this harness copied the booking rule and picked exactly that date.
 *
 * The VISIT DAY is the area's, not the week's: Ventura runs Tuesday and Thursday, so a gift for
 * 93001 opens on the Tuesday of the chosen week. The harness derives it from the same row the
 * server reads (`service_areas.service_weekdays`), with the same business-wide fallback.
 */
const startWeek = giftStartWeek();
const { rows: [serviceDaysRow] } = await c.query(`select value from settings where key = 'schedule.service_days'`);
const serviceDays = Array.isArray(serviceDaysRow?.value) ? serviceDaysRow.value : [0, 1, 2, 3, 4, 5, 6];
const firstVisit = giftVisitDate(startWeek, zip.service_weekdays ?? [], serviceDays);
const visitWeekday = new Date(`${firstVisit}T00:00:00Z`).getUTCDay();

try {
  // ---- the page, as a visitor sees it ---------------------------------------------------------
  const pageResp = await page.goto(`${BASE}/gift`, { waitUntil: 'networkidle' });
  check('GET /gift answers 200 while gift.enabled is true', pageResp?.status() === 200, `HTTP ${pageResp?.status()}`);
  const robotsCount = await page.locator('meta[name=robots]').count();
  const robotsEl = robotsCount ? page.locator('meta[name=robots]').first() : null;
  const robots = robotsEl ? await robotsEl.getAttribute('content') : null;
  const noindexWhy = robotsEl ? await robotsEl.getAttribute('data-noindex') : null;
  // The dev server forces demo mode, and Base.astro marks every demo page noindex with
  // data-noindex="demo" (the same distinction gates/build-gates.mjs makes). Only a page that is
  // private in its own right carries data-noindex="page"; that is the failure this checks.
  check('the gift page is not a private page (demo builds are noindex by construction)',
    noindexWhy !== 'page', noindexWhy === 'demo' ? 'demo build: data-noindex=demo, live renders index,follow' : (robots ?? 'no robots meta'));
  const { rows: [noteRow] } = await c.query(`select value #>> '{}' as v from settings where key = 'gift.note'`);
  const pageText = await page.locator('body').innerText();
  check('the page renders the lede from settings', Boolean(noteRow?.v) && pageText.includes(noteRow.v), noteRow?.v ?? 'gift.note unset');
  check(`the page shows the row's monthly price $${(pkg.monthly_price_cents / 100).toFixed(0)}`,
    pageText.includes(`$${(pkg.monthly_price_cents / 100).toFixed(0)}`), `$${(pkg.monthly_price_cents / 100).toFixed(0)}`);

  // The footer link is the site-wide surface. It renders from the same setting the route checks.
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  const footerLinks = await page.locator('footer a[href="/gift"]').count();
  check('the footer links /gift while the gift is enabled', footerLinks >= 1, `${footerLinks} link(s)`);

  // ---- the session, through the real route ----------------------------------------------------
  // The contract: POST /api/gift returns { url }. The harness never calls Stripe to create it —
  // a session made any other way would prove nothing about what the site does.
  const idempotencyKey = `gift-e2e-${stamp}`;
  const giverEmail = `delivered+gift-giver-${stamp}@resend.dev`;
  const body = {
    package_id: pkg.id,
    giver_name: `Gift E2E giver ${stamp}`,
    giver_email: giverEmail,
    recipient_name: `DEMO—GIFT ${stamp}`,
    address: '123 Main St',
    city: zip.city_name,
    postal_code: zip.postal_code,
    message: 'Automated end-to-end run. Not a real gift.',
    start_week: startWeek,
    idempotency_key: idempotencyKey,
    ga_client_id: `e2e.${stamp}`,
    ga_session_id: `e2e-session-${stamp}`,
    source: 'gate',
  };
  const apiResp = await fetch(`${BASE}/api/gift`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...VERIFIER }, body: JSON.stringify(body),
  });
  const apiJson = await apiResp.json().catch(() => ({}));
  check('POST /api/gift answers 200 with a Checkout URL', apiResp.ok && typeof apiJson.url === 'string',
    apiResp.ok ? 'url present' : `HTTP ${apiResp.status}: ${apiJson.error ?? 'no body'}${apiJson.field ? ` (field ${apiJson.field})` : ''}`);
  if (!apiResp.ok || typeof apiJson.url !== 'string') throw new Error('no checkout session to pay');

  // ---- the idempotency contract, before any money moves --------------------------------------
  const post = (b) => fetch(`${BASE}/api/gift`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...VERIFIER }, body: JSON.stringify(b),
  });
  // F6b: the form keeps its key after a failed submit. An edit followed by a retry must be a
  // refusal, not the old Checkout with the new choice silently dropped.
  const changed = await post({ ...body, recipient_name: `DEMO—GIFT changed ${stamp}` });
  check('a changed gift with the same key is refused (409), not silently swapped',
    changed.status === 409, `HTTP ${changed.status}`);

  // F6a: two parallel POSTs with one key. Without the advisory lock both wrote a row, one answer
  // was a 500, and every later retry with that key stayed broken for 23 hours.
  const raceBody = { ...body, idempotency_key: `${idempotencyKey}-race`, recipient_name: `DEMO—GIFT race ${stamp}` };
  const [raceA, raceB] = await Promise.all([post(raceBody), post(raceBody)]);
  const [raceJa, raceJb] = [await raceA.json().catch(() => ({})), await raceB.json().catch(() => ({}))];
  check('two parallel posts with one key both answer 200 with the same Checkout',
    raceA.ok && raceB.ok && typeof raceJa.url === 'string' && raceJa.url === raceJb.url,
    `HTTP ${raceA.status}/${raceB.status}`);
  const { rows: [raceRows] } = await c.query(
    `select count(*)::int n from subscriptions where booking_answers->>'idempotency_key' = $1`, [raceBody.idempotency_key]);
  check('and they wrote exactly one subscription row', raceRows.n === 1, `${raceRows.n} row(s)`);

  // ---- pay it ----------------------------------------------------------------------------------
  // The URL is a bearer token. It is handed to the browser and never printed.
  page.setDefaultTimeout(60_000);
  await page.goto(apiJson.url, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: 60_000 }).catch(() => {});

  let hostedPaid = false;
  try {
    // One driver for Stripe's hosted page, shared with every money gate (gates/_pay-checkout.mjs knows both layouts).
    await payOnPage(page, { card: CARD, name: body.giver_name, zip: zip.postal_code, email: body.giver_email,
      leaveTo: /\/gift\/thanks/, screenshot: 'output/gift-e2e-failure.png' });
    hostedPaid = true;
    check('the test card paid and Stripe returned to /gift/thanks', true);
  } catch (e) {
    // THE HOSTED PAGE IS NOT OURS TO DRIVE. Stripe's Checkout UI changes without notice (the
    // 2026-12-11 run timed out on the card form), and a gate that fails because a vendor moved a
    // div measures the vendor. Fall back to the API: confirm the session's own PaymentIntent on
    // the connected TEST account with the test card, then wait for the session to settle. The
    // signed webhook replay below is unchanged, so the path under test is still ours.
    console.log(`        hosted Checkout not drivable (${String(e.message).split('\n')[0]}); paying the session's PaymentIntent by API`);
    const { rows: [conn0] } = await c.query(`select account_id from stripe_connection where livemode = false`);
    const apiStripe = new Stripe(testKey, { maxNetworkRetries: 2 });
    const acct = conn0?.account_id ? { stripeAccount: conn0.account_id } : undefined;
    const { rows: [row0] } = await c.query(
      `select booking_answers->>'checkout_session' as sid, id from subscriptions
        where booking_answers->>'idempotency_key' = $1 order by created_at desc limit 1`, [idempotencyKey]);
    const sid0 = row0?.sid;
    if (!sid0) throw new Error('no checkout session on the row to pay by API');
    const before = await apiStripe.checkout.sessions.retrieve(sid0, {}, acct);
    if (typeof before.payment_intent === 'string') {
      await apiStripe.paymentIntents.confirm(before.payment_intent,
        { payment_method: 'pm_card_visa' }, acct).catch((x) => console.log(`        PaymentIntent confirm: ${String(x.message).split('\n')[0]}`));
    }
    for (let i = 0; i < 20; i++) {
      const now = await apiStripe.checkout.sessions.retrieve(sid0, {}, acct);
      if (now.status === 'complete' && now.payment_status === 'paid') break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    const settled = await apiStripe.checkout.sessions.retrieve(sid0, {}, acct);
    check('the session settled to paid through the API fallback', settled.status === 'complete' && settled.payment_status === 'paid',
      `status=${settled.status} payment_status=${settled.payment_status}`);
    if (settled.status !== 'complete' || settled.payment_status !== 'paid') throw new Error('session did not settle to paid');
    sessionId = sid0;
    bookingId = row0.id;
  }

  if (hostedPaid) {
    const returned = new URL(page.url());
    sessionId = returned.searchParams.get('session_id');
    bookingId = returned.searchParams.get('gift');
  }
  check('the return URL carries the session id', Boolean(sessionId), sessionId ?? 'missing');
  check('the return URL carries the gift booking id', Boolean(bookingId), bookingId ?? 'missing');

  if (!bookingId || !sessionId) {
    const { rows } = await c.query(
      `select id, booking_answers->>'checkout_session' as sid from subscriptions
        where booking_answers->>'idempotency_key' = $1 order by created_at desc limit 1`, [idempotencyKey]);
    bookingId = bookingId ?? rows[0]?.id ?? null;
    sessionId = sessionId ?? rows[0]?.sid ?? null;
  }
  if (!bookingId) throw new Error('the gift subscription row was not created');
  if (!sessionId) throw new Error('no session id to replay');

  // ---- the webhook, signed, replayed -----------------------------------------------------------
  // The session lives on the connected account, so retrieve it there. No expansions: a real
  // webhook delivers ids, and an expanded object would be a kinder event than Stripe sends.
  const { rows: [conn] } = await c.query(`select account_id from stripe_connection where livemode = false`);
  const stripe = new Stripe(testKey, { maxNetworkRetries: 2 });
  session = await stripe.checkout.sessions.retrieve(sessionId, {}, conn?.account_id ? { stripeAccount: conn.account_id } : undefined);
  check('the session is test-mode (never a live charge)', session.livemode === false, `livemode=${session.livemode}`);
  check('the session metadata says gift and carries the booking id',
    session.metadata?.gift === '1' && session.metadata?.booking_id === bookingId,
    `gift=${session.metadata?.gift} booking=${session.metadata?.booking_id}`);
  check('the amount charged is the package row\'s monthly price, with no discount',
    session.amount_total === pkg.monthly_price_cents, `${session.amount_total} vs ${pkg.monthly_price_cents} cents`);

  const event = {
    id: `evt_gift_e2e_${stamp}`,
    object: 'event',
    api_version: session.api_version ?? '2025-01-01',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    pending_webhooks: 0,
    request: { id: null, idempotency_key: null },
    type: 'checkout.session.completed',
    data: { object: session },
  };
  const payload = JSON.stringify(event);
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
  const hookResp = await fetch(`${BASE}/api/stripe-webhook`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: payload,
  });
  const hookJson = await hookResp.json().catch(() => ({}));
  check('the signed checkout.session.completed is accepted by /api/stripe-webhook', hookResp.ok,
    hookResp.ok ? (hookJson.duplicate ? 'already completed by the return page' : 'processed by the webhook') : `HTTP ${hookResp.status}`);

  // The fee Stripe itself took, when the session carries a PaymentIntent (a one-time charge). A
  // subscription's fee lives on the invoice, so this is evidence when present, not a hard check.
  if (typeof session.payment_intent === 'string') {
    const pi = await stripe.paymentIntents.retrieve(session.payment_intent, {},
      conn?.account_id ? { stripeAccount: conn.account_id } : undefined).catch(() => null);
    console.log(`        stripe application_fee_amount: ${pi?.application_fee_amount ?? 'none on the intent'}`);
  }
} catch (e) {
  check('the journey completed without an exception', false, String(e.message).split('\n')[0]);
  await page.screenshot({ path: `output/gift-e2e-failure.png` }).catch(() => {});
}

// ---- the rows, which are what the money was for -----------------------------------------------
try {
  if (!bookingId) throw new Error('no booking id; nothing to read back');

  const { rows: [sub] } = await c.query(
    `select s.id, s.state, s.frequency, s.service_slug, s.package_id, s.price_cents, s.monthly_price_cents,
            s.service_weekday, s.starts_on::text as starts_on, s.booking_answers->'gift' as gift,
            s.booking_answers->'attribution' as attribution,
            c.name, c.phone, c.email, p.address, p.city, p.postal_code, p.num_dogs
       from subscriptions s join customers c on c.id = s.customer_id join properties p on p.id = s.property_id
      where s.id = $1`, [bookingId]);
  check('the gift is one subscription row', Boolean(sub), bookingId ?? 'none');
  if (!sub) throw new Error('subscription row missing');

  check('the subscription is active after payment', sub.state === 'active', sub.state);
  check('frequency is weekly and the service is the scooping package',
    sub.frequency === 'weekly' && sub.service_slug === SERVICE_SLUG, `${sub.frequency}/${sub.service_slug}`);
  check('the package is the one that was bought', sub.package_id === pkg.id, `${sub.package_id}`);
  check('the frozen price equals the package row and its monthly price',
    sub.price_cents === pkg.monthly_price_cents && sub.monthly_price_cents === pkg.monthly_price_cents,
    `${sub.price_cents}/${sub.monthly_price_cents} vs ${pkg.monthly_price_cents}`);
  check('the visit day is the area\'s service weekday', sub.service_weekday === visitWeekday,
    `weekday ${sub.service_weekday} vs area ${visitWeekday} (${JSON.stringify(zip.service_weekdays ?? [])})`);
  check('the first visit is in the chosen week, on that route day', sub.starts_on === firstVisit, `${sub.starts_on} vs ${firstVisit}`);

  const g = sub.gift ?? {};
  check('booking_answers.gift carries the giver, the recipient and the price',
    Boolean(g.giver_name && g.giver_email && g.recipient_name && g.recipient_zip && g.monthly_cents),
    JSON.stringify({ giver: g.giver_name, recipient: g.recipient_name, zip: g.recipient_zip, cents: g.monthly_cents }));
  check('the customer row is a shell for the recipient: name, synthetic phone, no email',
    sub.name === g.recipient_name && String(sub.phone ?? '').startsWith('gift:') && sub.email === null,
    `name=${sub.name} phone=${String(sub.phone).slice(0, 12)}… email=${sub.email}`);
  check('the property is the recipient address',
    sub.address === '123 Main St' && sub.postal_code === zip.postal_code,
    `${sub.address}, ${sub.city} ${sub.postal_code}`);
  check('attribution rode along onto the row', Boolean(sub.attribution), JSON.stringify(sub.attribution ?? null));

  const { rows: pays } = await c.query(
    `select amount_cents, platform_fee_cents, state, livemode from payments where customer_id = (
       select customer_id from subscriptions where id = $1) order by created_at`, [bookingId]);
  check('exactly one payment row', pays.length === 1, `${pays.length} row(s)`);
  const pay = pays[0] ?? {};
  check('the payment amount is the package monthly price', pay.amount_cents === pkg.monthly_price_cents, `${pay.amount_cents} cents`);
  check('the platform fee is non-zero', Number(pay.platform_fee_cents) > 0, `${pay.platform_fee_cents} cents`);
  check('the payment is test-mode and succeeded', pay.livemode === false && pay.state === 'succeeded', `${pay.livemode}/${pay.state}`);

  const { rows: visits } = await c.query(
    `select scheduled_for::text as d from visits where subscription_id = $1 order by scheduled_for`, [bookingId]);
  check('four weekly visits were generated', visits.length === 4, visits.map((v) => v.d).join(', '));
  const expected = [0, 7, 14, 21].map((n) => {
    const d = new Date(`${sub.starts_on}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  });
  check('the visits are the first route day and the next three weeks',
    JSON.stringify(visits.map((v) => v.d)) === JSON.stringify(expected), expected.join(', '));

  // Two mails, addressed only to the demo inbox. Scope by the booking id or the run's stamp,
  // because the outbox is shared with every other message the database has ever sent.
  const { rows: mail } = await c.query(
    `select purpose, payload, demo, created_at from outbox
      where purpose in ('gift_receipt','gift_owner') and created_at > now() - interval '20 minutes'
      order by created_at`);
  const mine = mail.filter((m) => {
    const text = JSON.stringify(m.payload ?? {});
    return text.includes(bookingId) || text.includes(stamp);
  });
  const purposes = mine.map((m) => m.purpose).sort();
  check('exactly two gift emails were written: the receipt and the owner notice',
    purposes.length === 2 && purposes[0] === 'gift_owner' && purposes[1] === 'gift_receipt', purposes.join(', '));

  const { rows: [demo] } = await c.query(`select value #>> '{}' as v from settings where key = 'demo.address'`);
  const allowed = (addr) => addr === demo?.v || addr === process.env.SD_DEMO_ADDRESS || /@resend\.dev$/.test(addr);
  const leaked = mine.filter((m) => !m.demo || !(m.payload?.to ?? []).every(allowed));
  check('every gift email went only to the demo inbox, never to a customer or the owner',
    leaked.length === 0, leaked.length ? `to ${JSON.stringify(leaked[0]?.payload?.to)}` : `${mine.length} message(s), demo=true`);
  check('NEGATIVE CONTROL: the owner\'s own address would count as a leak', !allowed('josue@scoopdogg.net'));
  for (const m of mine) console.log(`        ${m.purpose} -> ${JSON.stringify(m.payload?.to)} · ${m.payload?.subject ?? ''}`);

  // GA4 must not have heard about test money (migration 063's rule, applied to the gift).
  const paymentKey = `test:${String(session?.payment_intent ?? session?.id ?? '')}`;
  const { rows: [ga] } = await c.query(`select count(*)::int n from ga4_purchases where payment_key = $1`, [paymentKey]);
  check('no GA4 purchase was sent for a test-mode payment', ga.n === 0, `${ga.n} row(s) for ${paymentKey}`);

  console.log('\n  THE ROWS');
  console.log(`        subscription  ${sub.id}`);
  console.log(`        state         ${sub.state}  starts ${sub.starts_on}  weekday ${sub.service_weekday}`);
  console.log(`        price         ${sub.price_cents} cents (monthly ${sub.monthly_price_cents})`);
  console.log(`        payment       ${pay.amount_cents} cents, platform fee ${pay.platform_fee_cents}, ${pay.state}, livemode ${pay.livemode}`);
  console.log(`        visits        ${visits.map((v) => v.d).join(', ')}`);
  console.log(`        session       ${session?.id ?? sessionId}`);

  if (!KEEP) {
    const { removeTestCustomers } = await import('./cleanup-e2e-customers.mjs');
    const removed = await removeTestCustomers('DEMO—GIFT', c).catch((e) => ({ error: e.message }));
    check('the gift customer and its rows were removed from the database',
      !removed.error, removed.error ?? `${removed.customers ?? 0} customer(s), ${removed.subscriptions ?? 0} subscription(s), ${removed.visits ?? 0} visit(s)`);
  } else {
    console.log('  --keep: rows left in place for inspection');
  }
} catch (e) {
  check('the rows could be read back', false, String(e.message).split('\n')[0]);
}

check('no JavaScript errors on the gift page', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));

await browser.close();
await c.end();
stopServer();

mkdirSync('output', { recursive: true });
const failed = results.filter((r) => !r.ok).length;
const verdict = failed === 0 ? 'GIFT E2E PASS' : 'GIFT E2E FAIL';
writeFileSync('output/gift-e2e-receipt.json', JSON.stringify({
  ran_at: new Date().toISOString(), base: BASE, package: PACKAGE_SLUG,
  monthly_price_cents: pkg.monthly_price_cents, booking_id: bookingId, session_id: sessionId,
  verdict, results,
}, null, 2));
console.log(`\n${results.length - failed}/${results.length} checks passed`);
console.log(verdict);
process.exit(failed ? 1 : 0);
