/**
 * The generated test tier: 32 paths through the booking journey, walked in a real browser against the LOCAL DEMO SERVER.
 *
 *   node scripts/dev-server.mjs --port 4330        (forces demo mode and Stripe test mode; needs a build)
 *   node gates/booking-paths.mjs [--base http://127.0.0.1:4330]
 *   node gates/booking-paths.mjs --write            regenerate gates/booking-paths.generated.json from the machine
 *
 * SAFE BY CONSTRUCTION. Every /api/booking/* call is answered by a stub in the browser (`page.route`), so no request
 * reaches the dev server's functions, the database, Stripe or an inbox, whatever the server is wired to. The checkout
 * stub returns a URL on this origin that is never a Stripe page. Nothing here pays, submits a production form or emails.
 *
 * WHAT IT PROVES. After each event the page must show the step the machine says it is in, the checkout and quote exits
 * must leave, and the page's SHADOW machine must not have reported a disagreement (`shadow.disagree` through track).
 * One disagreement is already known and is reported, not failed: a review the machine calls request-only still reads
 * "Pay ... and book" (finding 2 of the 2026-11-02 statechart report; stage 4 of the migration fixes the page).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { FILE, readCommitted } from './_booking-paths.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : d; };

if (process.argv.includes('--write')) {
  const { compileServer, cleanupCompile } = await import('./_compile.mjs');
  const { loadCatalog, alphabet } = await import('./_booking-model.mjs');
  const { generate } = await import('./_booking-paths.mjs');
  const out = compileServer();
  const at = (f) => import(`${out}/src/shared/${f}.js`);
  const shared = { derive: await at('booking-derive'), pricing: await at('pricing'), graph: await at('service-graph') };
  const { createBookingMachine } = await at('booking-machine');
  const catalog = loadCatalog();
  const policy = { cleanupPolicy: 'required_beyond_two_weeks', payAfterOffered: true };
  const gen = generate({ shared, machine: createBookingMachine(catalog, policy), catalog, events: alphabet({ shared, catalog }), policy });
  writeFileSync(FILE, JSON.stringify(gen, null, 1) + '\n');
  console.log(`wrote ${FILE}: ${gen.paths.length} paths, ${gen.edges_covered} of ${gen.edges_on_terminal_paths} edges on terminal paths`);
  cleanupCompile(out);
  process.exit(0);
}

const { chromium } = await import('playwright');
const base = arg('--base', 'http://127.0.0.1:4330');
const tier = readCommitted();
if (!tier) { console.error('no gates/booking-paths.generated.json: run with --write'); process.exit(1); }
const catalog = JSON.parse(readFileSync('content/catalog.json', 'utf8'));
const area = catalog.areas.find((a) => a.bookable);
const zip = Object.entries(catalog.postal_codes).find(([, slug]) => slug === area.slug)[0];
const LAST = { this_week: 'This week', two_weeks: '1–2 weeks ago', month: '3–6 weeks ago', longer: 'Longer than that' };
const HEADING = { service: /what do you need/i, price: /here.s your price/i, zip: /where.s your yard/i, day: /when should we/i, details: /almost done/i, review: /review your booking/i, waitlisted: /you.re on the list/i, request: /booking received/i };

let pass = 0, fail = 0, known = 0;
const browser = await chromium.launch();
for (const path of tier.paths) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const posted = [];
  const stub = { zipServed: true, dates: 4, checkout: 'checkout' };
  await page.route('**/api/booking/**', async (route) => {
    const u = new URL(route.request().url());
    const name = u.pathname.split('/').pop();
    let body = {};
    try { body = JSON.parse(route.request().postData() || '{}'); } catch { /* not json */ }
    if (name === 'track') { posted.push(body); return route.fulfill({ json: { recorded: false } }); }
    if (name === 'zip') return route.fulfill({ json: stub.zipServed ? { served: true, area_slug: area.slug, area_name: area.name } : { served: false, known: false } });
    if (name === 'price') return route.fulfill({ json: { dates: Array.from({ length: stub.dates }, (_, i) => ({ date: `2026-12-0${i + 1}`, weekday: 2, label: `Tuesday, Dec ${i + 1}`, full: false })), first_charge_cents: 0 } });
    if (name === 'checkout') return route.fulfill({ json: stub.checkout === 'checkout' ? { mode: 'checkout', url: '/?stub=checkout' } : { mode: 'request', start_label: 'Tuesday, Dec 1' } });
    if (name === 'waitlist') return route.fulfill({ json: { ok: true } });
    return route.fulfill({ status: 404, json: { error: 'stubbed: not part of the booking journey' } });
  });
  let failure = '', knownNote = '';
  try {
    for (let i = 0; i < path.steps.length && !failure; i++) {
      const s = path.steps[i], e = s.event, u = s.ui;
      const rest = path.steps.slice(i + 1);
      const nextDates = rest.find((x) => x.event.type === 'DATES');
      if (nextDates) stub.dates = nextDates.event.count;
      const nextZip = rest.find((x) => x.event.type === 'ZIP_RESULT');
      if (nextZip) stub.zipServed = nextZip.event.served;
      const nextOut = rest.find((x) => x.event.type === 'CHECKED_OUT');
      if (nextOut) stub.checkout = nextOut.event.mode;
      const btn = (text, scope = page) => scope.locator('button', { hasText: text }).first();
      switch (e.type) {
        case 'ENTER': {
          const sel = e.selection;
          if (e.picked === 'package') { const p = catalog.packages.find((x) => x.id === sel.packageId); await page.goto(`${base}/book?package=${p.slug}&zip=${zip}`); }
          else if (e.picked === 'service') await page.goto(`${base}/book?service=${sel.service}`);
          else await page.goto(`${base}/book`);
          await page.waitForSelector('h1');
          break;
        }
        case 'PICK_SERVICE': await page.locator('button[aria-pressed]', { hasText: u.service }).first().click(); break;
        case 'PICK_PACKAGE': case 'PICK_TIER': await page.locator('button[aria-pressed]', { hasText: u.text }).first().click(); break;
        case 'TOGGLE_ADDON': case 'TOGGLE_PLAN': {
          const row = page.locator(`[data-add-on="${u.row}"]`);
          if (u.single) { await row.locator('button').first().click(); break; }
          if ((await row.locator('button').first().getAttribute('aria-expanded')) !== 'true') await row.locator('button').first().click();
          await row.locator('button[aria-pressed]', { hasText: u.text }).first().click();
          break;
        }
        case 'SET_FOLLOW': await page.locator(`[data-follow-on="${u.row}"] button`, { hasText: u.text }).first().click(); break;
        case 'ANSWER_LAST': await btn(LAST[e.key]).click(); break;
        case 'SET_LANE': await btn(e.lane === 'payafter' ? 'Pay after my first visit' : 'Start now').click(); break;
        case 'CONTINUE': await btn(/choose my (start )?day/i).click(); break;
        case 'ZIP_RESULT': await page.fill('#bk-zip', zip); await btn('See my days').click(); break;
        case 'DATES': await page.waitForSelector('button[aria-pressed], :text("Join the waitlist")'); break;
        case 'PICK_DAY': await page.locator('button[aria-pressed]').first().click(); break;
        case 'GO_WAITLIST': await btn('Join the waitlist').click(); break;
        case 'SUBMIT':
          await page.fill('#bk-name', 'Test Person'); await page.fill('#bk-address', '1 Test St'); await page.fill('#bk-email', 'test@example.com'); await page.fill('#bk-phone', '8055550100');
          await btn('Review and book').click(); break;
        case 'AGREE': { const box = page.locator('[data-consent-block] input[type=checkbox]'); if (await box.count()) await box.setChecked(e.on); break; }
        case 'CHECKED_OUT': await btn(/Pay .* and book|Save my card and book/).click(); break;
        case 'JOINED': await page.fill('#wl-email', 'test@example.com'); await btn('Tell me when you reach me').click(); break;
        case 'BACK': await btn('Back').click(); break;
        default: failure = `no driver for ${e.type}`;
      }
      if (failure) break;
      // The page must now show what the machine says.
      if (s.exit === 'stripe') await page.waitForURL(/stub=checkout/, { timeout: 5000 }).catch(() => { failure = `step ${i + 1} ${e.type}: expected to leave for checkout, at ${page.url()}`; });
      else if (s.exit === 'quote') await page.waitForURL(/custom-quote/, { timeout: 5000 }).catch(() => { failure = `step ${i + 1} ${e.type}: expected to leave for a quote, at ${page.url()}`; });
      else if (HEADING[s.step]) await page.getByRole('heading', { name: HEADING[s.step] }).first().waitFor({ timeout: 5000 }).catch(() => { failure = `step ${i + 1} ${e.type}: expected the ${s.step} screen`; });
      if (!failure && s.step === 'review' && s.outcome === 'request') knownNote = 'review is request-only but still says Pay';
      if (e.type === 'DATES') await page.waitForTimeout(0);
    }
    const shadowSaid = posted.filter((b) => b.step === 'shadow.disagree').map((b) => b.detail);
    const ignorable = (d) => /^review says Pay but/.test(d);
    const real = shadowSaid.filter((d) => !ignorable(d));
    if (!failure && real.length) failure = `shadow machine disagreed: ${real.join(' | ')}`;
    if (!failure && shadowSaid.some(ignorable)) known++;
  } catch (err) { failure = String(err.message || err).split('\n')[0]; }
  const label = `path ${path.n}: ${path.steps.map((s) => s.event.type).join(' > ').slice(0, 100)}`;
  console.log(`  ${failure ? 'FAIL' : 'PASS'}  ${label}${failure ? ` — ${failure}` : knownNote ? ` (known: ${knownNote})` : ''}`);
  failure ? fail++ : pass++;
  await ctx.close();
}
await browser.close();
console.log(`  note  ${known} paths reached the known request-only review that still says Pay`);
console.log(`RESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
