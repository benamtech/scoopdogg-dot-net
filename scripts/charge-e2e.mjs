/**
 * Charge for a job, end to end, in Stripe TEST mode — the receipt the lead returns for b8.
 *
 *   node --env-file=.env.local scripts/charge-e2e.mjs [--base http://127.0.0.1:4331]
 *
 * WHAT IT DOES. Signs in to the admin the way a person does (`gates/_admin-session.mjs`), posts
 * one job through `charge-for-job` with a `DEMO—` lead, then walks the customer's side through
 * the SHIPPED functions: `viewQuote`, `acceptanceTerms`, `acceptQuote`, a real test-card Checkout,
 * `confirmQuotePayment`. It then reads the money back from two places that do not share a code
 * path — our `payments` row and Stripe's own session / PaymentIntent / ApplicationFee — and
 * requires them to agree with `stripe_connection.platform_fee_bps` through the same rule
 * `feeCentsFor()` in `server/lib/money.ts` uses.
 *
 * WHY THE ACCEPT LEG IS HERE AND NOT IN THE ENDPOINT. `charge-for-job` returns the customer's
 * quote link and creates no Checkout; the deposit is charged only when the customer opens that
 * page and approves (the same rail every quote uses). A test that stopped at the POST would prove
 * a link was made, not that the fee was taken.
 *
 * WHAT IT LEAVES. Every database row this run made — lead, customer, property, subscription,
 * quote, invoice, payment — is deleted at the end, scoped by the stamped lead name, and the
 * script proves they are gone. The Stripe TEST customer and Checkout session stay on the
 * connected test account on purpose (Stripe's own record of a test charge is not ours to erase).
 * Mail goes to Resend's sandbox at a `resend.dev` address; no key, token or card number is
 * printed.
 *
 * EXIT CODE 1 ON ANY FAIL. A FAIL is a fact about the build, not a warning.
 */
import path from 'node:path';
import pg from 'pg';
import { adminSession } from '../gates/_admin-session.mjs';
import { compileServer, cleanupCompile } from '../gates/_compile.mjs';
import { payCheckout } from '../gates/_pay-checkout.mjs';
import { loadEnv } from './_env.mjs';

// A bare run resolves the same environment `--env-file=.env.local` would; nothing is printed.
loadEnv();

const STAMP = Date.now().toString().slice(-8);
const NAME = `DEMO—Charge ${STAMP}`;
const PHONE = `805555${STAMP.slice(-4)}`;
const EMAIL = `delivered+sd-charge-${STAMP}@resend.dev`;
const AMOUNT = 9900;

// The compiled rail's own notifications go to the sandbox too, so a test never reaches a person.
process.env.SD_FORCE_DEMO = '1';
process.env.SD_DEMO_ADDRESS = EMAIL;

const BASE = (() => {
  const i = process.argv.indexOf('--base');
  const eq = process.argv.find((a) => a.startsWith('--base='));
  return (i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : eq ? eq.slice('--base='.length) : 'http://127.0.0.1:4331')
    .replace(/\/+$/, '');
})();

let pass = 0, fail = 0;
const ok = (w, d = '') => { pass++; console.log(`  PASS  ${w}${d ? ` — ${d}` : ''}`); };
const no = (w, d = '') => { fail++; console.log(`  FAIL  ${w}${d ? ` — ${d}` : ''}`); };
const check = (cond, w, d = '') => (cond ? ok(w, d) : no(w, d));

// `adminSession` mints a login code in whatever DATABASE_URL points at, so pointing this at a
// deployed host would sign in to the real admin. Local is the default; anything else is explicit
// (b8-fix F13).
{
  let host = '';
  try { host = new URL(BASE).hostname; } catch { /* not a URL: refused below */ }
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !process.argv.includes('--allow-remote')) {
    no('the base is local', `${BASE} is not 127.0.0.1/localhost — pass --allow-remote to run it there on purpose`);
    process.exit(1);
  }
}
const dollars = (cents) => `$${(cents / 100).toFixed(2)} (${cents}¢)`;
const redactLink = (url) => String(url).replace(/\/quote\/[^/?#]+/, '/quote/<token>');
const uuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

if (!process.env.DATABASE_URL) {
  no('DATABASE_URL is set', 'run with: node --env-file=.env.local scripts/charge-e2e.mjs');
  process.exit(1);
}

const out = compileServer();
const p = (f) => path.resolve(out, f);
const Q = await import(p('server/lib/quotes.js'));
const M = await import(p('src/shared/quote-math.js'));

const c = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true } });
await c.connect();
c.on('error', (e) => console.log(`  (connection error: ${e.message})`));

// sendQuote now matches an existing customer by phone, so the quote's customer can predate this
// run. Only rows this run created are deleted at the end (b8-fix F13).
const { rows: preCustomers } = await c.query(
  `select id from customers where deleted_at is null and regexp_replace(phone, '\\D', '', 'g') = $1`, [PHONE]);
const preCustomerIds = new Set(preCustomers.map((r) => r.id));

/** The receipt. Only ids and amounts; no key, token or card data. */
const receipt = {
  lead_id: null, quote_id: null, quote_number: null, subscription_id: null,
  payment_id: null, amount_cents: null, fee_cents: null, fee_bps: null, stripe_session: null,
};

let session = null;
let ids = { quote: null, subscription: null, customer: null };

try {
  // ───────────────────────────────────────────────────── A. the owner signs in and charges
  console.log(`\ncharge-e2e — ${BASE}, Stripe TEST, lead "${NAME}"`);
  console.log('\nA. Josue signs in and charges a job from his phone');
  session = await adminSession(BASE);
  check(session.role === 'admin' || session.role === 'superadmin', 'the admin session belongs to an owner', session.role);

  const resp = await session.api('charge-for-job', {
    method: 'POST',
    body: {
      name: NAME,
      phone: PHONE,
      email: EMAIL,
      address: '1 Charge Test Way',
      postal_code: '93030',
      description: 'One-time dog poop cleanup — test',
      amount_cents: AMOUNT,
    },
  });

  const view = resp.quote ?? {};
  const qRow = view.quote ?? {};
  const numbers = view.numbers ?? {};
  const lead = resp.lead ?? {};
  let token = lead.request_token ?? view.lead?.request_token ?? null;
  if (!token) {
    try { token = new URL(String(resp.url)).pathname.split('/').filter(Boolean).pop(); } catch { token = null; }
  }

  receipt.lead_id = lead.id ?? view.lead?.id ?? null;
  receipt.quote_id = qRow.id ?? null;
  receipt.quote_number = qRow.number ?? resp.number ?? null;
  receipt.subscription_id = qRow.subscription_id ?? null;
  ids = { quote: receipt.quote_id, subscription: receipt.subscription_id, customer: qRow.customer_id ?? null };

  check(uuid(receipt.lead_id) && lead.name === NAME, 'the lead was made, stamped for cleanup', receipt.lead_id ?? 'none');
  check(typeof resp.url === 'string' && resp.url === `${BASE}/quote/${token}`, 'the response carries the customer link', redactLink(resp.url ?? ''));
  check(qRow.state === 'sent', 'the quote is sent', qRow.state ?? 'none');
  check(qRow.deposit_mode === 'fixed' && qRow.deposit_fixed_cents === AMOUNT,
    'the deposit is the whole amount, as a fixed rule', `${qRow.deposit_mode}/${qRow.deposit_fixed_cents}`);
  // The row is deliberately not frozen until the customer approves — acceptQuote writes the
  // totals then, like every other quote. Before that, the numbers block is what the page shows.
  check(numbers.required === AMOUNT && numbers.depositOnRequired?.cents === AMOUNT,
    'quote total_cents and deposit_cents are the amount on the page', `${numbers.required}/${numbers.depositOnRequired?.cents}`);
  check(view.lines?.length === 1 && view.lines[0].amount_cents === AMOUNT && view.lines[0].optional === false,
    'one required line for the amount', view.lines?.length);
  check(uuid(receipt.subscription_id), 'the job exists as a subscription', receipt.subscription_id ?? 'none');
  check(qRow.livemode === false, 'the quote is TEST mode (never live)', `livemode=${qRow.livemode}`);
  // The Checkout's mode follows the quote row. A live row here would make the next step a live
  // charge, so this is a hard stop, not a warning.
  if (qRow.livemode !== false) throw new Error('quote is not in Stripe TEST mode — refusing to accept or pay');

  // ───────────────────────────────────────────────────── B. the customer opens the link
  console.log('\nB. the customer opens the link');
  const v1 = await Q.viewQuote(c, token, { count: true });
  check(v1.stage === 'quote' && v1.quote?.id === receipt.quote_id, 'the link shows the sent quote', v1.stage);
  check(v1.quote?.deposit?.mode === 'fixed' && v1.quote?.deposit?.fixed_cents === AMOUNT,
    'the page offers the same deposit the owner set', JSON.stringify(v1.quote?.deposit ?? null));

  const { rows: [qpre] } = await c.query(`select is_improvement from quotes where id = $1`, [receipt.quote_id]);
  const { rows: [biz] } = await c.query(`select value from settings where key = 'business.name'`);
  const terms = M.acceptanceTerms({
    businessName: biz?.value ?? 'Scoop Dogg', number: receipt.quote_number,
    totalCents: AMOUNT, depositCents: AMOUNT, isImprovement: Boolean(qpre?.is_improvement),
  });

  // ───────────────────────────────────────────────────── C. approve, then pay the deposit
  console.log('\nC. the customer approves and pays on Stripe');
  const acc = await Q.acceptQuote(c, token, { quote_id: receipt.quote_id, name: NAME, chosen: [], terms }, { base: BASE, ip: '127.0.0.1', ua: 'charge-e2e' });
  check(typeof acc.checkout_url === 'string' && acc.checkout_url.includes('checkout.stripe.com'),
    'approval creates a Stripe Checkout for the deposit', acc.checkout_url ? redactLink(acc.checkout_url).slice(0, 40) : 'none');

  const { rows: [qf] } = await c.query(`select * from quotes where id = $1`, [receipt.quote_id]);
  check(qf.state === 'accepted' && qf.total_cents === AMOUNT && qf.deposit_cents === AMOUNT,
    'approval freezes the total and the deposit on the row', `${qf.state} ${qf.total_cents}/${qf.deposit_cents}`);
  receipt.stripe_session = qf.deposit_checkout;

  const returned = await payCheckout(acc.checkout_url, {
    name: NAME, leaveTo: new RegExp(`^${escRe(BASE)}/quote/`), screenshot: '/tmp/charge-e2e-checkout.png',
  });
  check(String(returned).startsWith(`${BASE}/quote/`), 'the test card is paid and Stripe returns to the quote page', redactLink(returned));

  const conf = await Q.confirmQuotePayment(c, qf.deposit_checkout, { mode: 'test', base: BASE });
  check(conf.paid === true, 'returning from Stripe records the deposit', conf.already ? 'the webhook had already recorded it' : 'recorded here');

  const { rows: [qpaid] } = await c.query(`select state, deposit_paid_at, total_cents, deposit_cents from quotes where id = $1`, [receipt.quote_id]);
  const { rows: [sub] } = await c.query(`select state, payment_state from subscriptions where id = $1`, [receipt.subscription_id]);
  check(!!qpaid.deposit_paid_at, 'deposit_paid_at is set', qpaid.deposit_paid_at ? new Date(qpaid.deposit_paid_at).toISOString() : 'null');
  check(qpaid.state === 'accepted' && qpaid.total_cents === AMOUNT && qpaid.deposit_cents === AMOUNT,
    'the paid quote is accepted for the full amount', `${qpaid.state} ${qpaid.total_cents}/${qpaid.deposit_cents}`);
  check(sub?.state === 'active' && sub?.payment_state === 'ok', 'the job is booked: subscription active', `${sub?.state}/${sub?.payment_state}`);

  // ───────────────────────────────────────────────────── D. the money, from both sides
  console.log('\nD. the fee, read from our books and from Stripe');
  const { rows: [conn] } = await c.query(`select platform_fee_bps from stripe_connection where livemode = false`);
  const bps = Number(conn?.platform_fee_bps);
  // The same rule as feeCentsFor() in server/lib/money.ts, from the same row.
  const expectedFee = Number.isFinite(bps) ? Math.min(Math.round((AMOUNT * bps) / 10_000), AMOUNT) : null;
  receipt.fee_bps = Number.isFinite(bps) ? bps : null;
  check(expectedFee !== null && expectedFee > 0, 'the platform fee is readable from stripe_connection', `${bps} bps -> ${expectedFee}¢`);

  const { rows: [pay] } = await c.query(
    `select p.id, p.amount_cents, p.platform_fee_cents, p.stripe_payment_id, i.livemode
       from payments p join invoices i on i.id = p.invoice_id
      where i.subscription_id = $1 and p.kind = 'deposit'`, [receipt.subscription_id]);
  receipt.payment_id = pay?.id ?? null;
  receipt.amount_cents = pay?.amount_cents ?? null;
  receipt.fee_cents = pay?.platform_fee_cents ?? null;
  check(pay?.amount_cents === AMOUNT, 'the payment row is for the amount', pay ? dollars(pay.amount_cents) : 'none');
  check(pay?.livemode === false, 'the invoice and payment are TEST mode', `livemode=${pay?.livemode}`);
  check(pay?.platform_fee_cents === expectedFee, 'the payment row carries the platform fee', pay ? `${pay.platform_fee_cents}¢ vs ${expectedFee}¢` : 'none');

  const { resolve } = await import(p('server/lib/stripe.js'));
  const { stripe, account } = await resolve('test');
  const cs = await stripe.checkout.sessions.retrieve(qf.deposit_checkout, { expand: ['payment_intent'] }, { stripeAccount: account });
  const pi = cs.payment_intent;
  check(cs.livemode === false && cs.payment_status === 'paid', 'Stripe says the session is a paid TEST session', `${cs.livemode}/${cs.payment_status}`);
  check(cs.amount_total === AMOUNT && cs.metadata?.quote_id === receipt.quote_id && cs.metadata?.kind === 'quote_deposit',
    'the Checkout is for the deposit and names the quote', `${cs.amount_total}¢`);
  check(pay?.stripe_payment_id === pi?.id, 'our payment row names the same PaymentIntent', pi?.id ?? 'none');

  // Stripe's list endpoints are eventually consistent: a fee made a second ago may not be
  // listable yet. Ask briefly rather than read "none" as "no fee".
  let listedFee;
  for (let i = 0; i < 10 && !listedFee; i++) {
    listedFee = (await stripe.applicationFees.list({ charge: pi.latest_charge, limit: 1 })).data[0];
    if (!listedFee) await new Promise((r) => setTimeout(r, 1500));
  }
  check(pi.application_fee_amount === expectedFee,
    'application_fee_amount equals the fee for the amount', `${pi.application_fee_amount}¢ vs ${expectedFee}¢`);
  check(listedFee?.amount === expectedFee && listedFee?.currency === 'usd',
    'Stripe\'s own ApplicationFee agrees', listedFee ? `${listedFee.amount}¢` : 'not listable yet');
  check(listedFee?.amount === pay?.platform_fee_cents,
    'Stripe and our books are the same number', `${listedFee?.amount}¢ / ${pay?.platform_fee_cents}¢`);
} catch (e) {
  no('the flow completed', `${e?.status ? `HTTP ${e.status} ` : ''}${String(e?.body?.error ?? e?.message ?? e).slice(0, 300)}`);
} finally {
  // ───────────────────────────────────────────────────── E. leave the database as we found it
  console.log('\nE. cleanup');
  let cleaned = false;
  try {
    await c.query('begin');
    const { rows: leads } = await c.query(`select id from leads where name = $1`, [NAME]);
    const leadIds = leads.map((r) => r.id);
    const { rows: qs } = leadIds.length
      ? await c.query(`select id, customer_id, subscription_id from quotes where lead_id = any($1::uuid[])`, [leadIds])
      : { rows: [] };
    const subIds = qs.map((r) => r.subscription_id).filter(Boolean);
    const custIds = qs.map((r) => r.customer_id).filter((id) => id && !preCustomerIds.has(id));
    if (leadIds.length) {
      await c.query(`delete from payments where invoice_id in (select id from invoices where subscription_id = any($1::uuid[]))
                       or customer_id = any($2::uuid[])`, [subIds, custIds]);
      await c.query(`delete from invoice_lines where invoice_id in (select id from invoices where subscription_id = any($1::uuid[]))`, [subIds]);
      await c.query(`delete from invoices where subscription_id = any($1::uuid[])`, [subIds]);
      await c.query(`delete from quotes where lead_id = any($1::uuid[])`, [leadIds]);
      await c.query(`delete from subscriptions where id = any($1::uuid[])`, [subIds]);
      await c.query(`delete from properties where customer_id = any($1::uuid[])`, [custIds]);
      await c.query(`delete from stripe_customers where customer_id = any($1::uuid[])`, [custIds]);
      await c.query(`delete from customers where id = any($1::uuid[])`, [custIds]);
      await c.query(`delete from leads where id = any($1::uuid[])`, [leadIds]);
      // Only this run's outbox rows: every payload it wrote carries the stamp.
      await c.query(`delete from outbox where demo = true and payload::text like $1`, [`%${STAMP}%`]);
    }
    await c.query('commit');
    cleaned = true;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    no('the cleanup transaction committed', String(e?.message ?? e).slice(0, 300));
  }

  if (cleaned) {
    const left = async (sql, params) => Number((await c.query(sql, params)).rows[0].n);
    const leftovers =
      await left(`select count(*)::int n from leads where name = $1`, [NAME]) +
      await left(`select count(*)::int n from quotes where id = $1::uuid`, [ids.quote]) +
      await left(`select count(*)::int n from subscriptions where id = $1::uuid`, [ids.subscription]) +
      (ids.customer && !preCustomerIds.has(ids.customer) ? await left(`select count(*)::int n from customers where id = $1::uuid`, [ids.customer]) : 0) +
      (receipt.payment_id ? await left(`select count(*)::int n from payments where id = $1::uuid`, [receipt.payment_id]) : 0);
    check(leftovers === 0, 'every row this run made is gone', `${leftovers} left`);
  }
  console.log('  the Stripe TEST customer and Checkout session stay on the connected test account (test mode, not ours to erase)');
  console.log('  history rows in `events` stay: that table is append-only and refuses DELETE by design');

  await c.end().catch(() => {});
  cleanupCompile();
  await session?.end?.();

  console.log('\n──────────────────────────────────────────────────────────');
  console.log('  RECEIPT (Stripe TEST mode — no keys, no card data)');
  console.log(`  lead id          ${receipt.lead_id ?? '-'}`);
  console.log(`  quote            ${receipt.quote_id ?? '-'}  #${receipt.quote_number ?? '-'}`);
  console.log(`  subscription id  ${receipt.subscription_id ?? '-'}`);
  console.log(`  payment id       ${receipt.payment_id ?? '-'}`);
  console.log(`  amount           ${receipt.amount_cents != null ? dollars(receipt.amount_cents) : '-'}`);
  console.log(`  platform fee     ${receipt.fee_cents != null ? dollars(receipt.fee_cents) : '-'}${receipt.fee_bps != null ? ` at ${receipt.fee_bps} bps` : ''}`);
  console.log(`  stripe session   ${receipt.stripe_session ?? '-'}`);
  console.log(`  ${fail === 0 ? 'PASS' : 'FAIL'}  ${pass} passed, ${fail} failed`);
  console.log('──────────────────────────────────────────────────────────');
  // Set the code and let the write above reach the pipe before exiting: `process.exit()` on its
  // own can drop buffered stdout when the lead captures the receipt.
  process.exitCode = fail === 0 ? 0 : 1;
  await new Promise((r) => process.stdout.write('', r));
  process.exit(process.exitCode);
}
