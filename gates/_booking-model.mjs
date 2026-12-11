/**
 * The booking machine, loaded for a gate: the SHIPPED module (compiled by tsc, never re-typed), the
 * catalog snapshot the build already keeps, the service graph's rows, an event alphabet derived from
 * those rows, and the analysis. `gates/booking-machine.mjs` judges with it and `gates/booking-paths.mjs`
 * writes the generated tests from it, so the two cannot look at different machines.
 *
 * WHERE THE GRAPH ROWS COME FROM. `content/catalog.json` is the build's snapshot of the public rows and does
 * not carry the service graph (zones, work, relations), and a gate that needs the live database cannot run
 * in a clean checkout or in CI without secrets. The graph's rows are INSERTED by migrations 055 and 056, which are
 * committed, so they are read from there: the same rows, offline. A later migration that changes them must
 * change this reader's file list, and `gates/service-graph.mjs` (live rows) is what catches the two drifting.
 */
import { readFileSync } from 'node:fs';
import { getAdjacencyMap } from '@xstate/graph';

const MIGRATIONS = ['migrations/055_how_the_work_relates.sql', 'migrations/056_the_rest_of_the_pairs.sql'];

export function graphRows() {
  const sql = MIGRATIONS.map((f) => readFileSync(f, 'utf8')).join('\n');
  const section = (table) => { const i = sql.indexOf(`insert into ${table}`); return i < 0 ? '' : sql.slice(i, sql.indexOf(';', i)); };
  const all = (text, re) => [...text.matchAll(re)];
  const zones = all(section('property_zones'), /\('(\w+)', '([^']*)', '[^']*', (true|false), \d+\)/g).map((m) => ({ slug: m[1], name: m[2], indoors: m[3] === 'true' }));
  const work_tasks = all(section('work_tasks'), /\('(\w+)', '([^']*)', (\d+), '/g).map((m) => ({ slug: m[1], name: m[2], stage: Number(m[3]) }));
  const work = all(section('service_work'), /\('([\w-]+)','(\w+)','(\w+)','(light|spot|full)'\)/g).map((m) => ({ service_slug: m[1], zone_slug: m[2], task_slug: m[3], depth: m[4] }));
  const relations = [...all(sql.slice(sql.indexOf('insert into service_relations')), /\('([\w-]+)','([\w-]+)','(add_on|follow_on)','([^']*)'\)/g)]
    .map((m) => ({ base_slug: m[1], other_slug: m[2], kind: m[3], customer_line: m[4] }));
  return { zones, work_tasks, work, relations };
}

export function loadCatalog() {
  const snap = JSON.parse(readFileSync('content/catalog.json', 'utf8'));
  return { ...snap, ...graphRows() };
}

/** The deterministic id of a thing for event alphabets: first and last of a list. */
const ends = (xs) => (xs.length > 1 ? [xs[0], xs.at(-1)] : xs);

export function alphabet({ shared, catalog }) {
  const { sizeChoices, offerRows } = shared.derive;
  const { tierPrice, bookableServices, CATCH_UP_SERVICE } = shared.pricing;
  const { graphOf } = shared.graph;
  const graph = graphOf(catalog);
  const priced = (t) => tierPrice(t).kind === 'price';
  const shapes = bookableServices(catalog);
  const ev = [];
  const sel = (o) => ({ service: '', packageId: '', tierId: '', addOns: [], addPlans: [], lastCleaned: '', deepClean: '', lane: 'prepay', ...o });
  const scoopPkg = catalog.packages.find((p) => p.service_slug === CATCH_UP_SERVICE);
  const oneTimePkgs = catalog.packages.filter((p) => p.service_slug !== CATCH_UP_SERVICE);
  const oneTier = catalog.tiers.find((t) => t.service_slug === 'one-time-dog-poop-cleanup' && priced(t) && !(t.covers_last_cleaned ?? []).length);
  const catchTier = catalog.tiers.find((t) => (t.covers_last_cleaned ?? []).includes('month'));
  // How the page can open: fresh, from a button, from a package link, with a ZIP, from a quote link, back from Stripe.
  ev.push({ type: 'ENTER', selection: sel({}), zip: 'none', picked: 'none', city: false, resume: false, quote: false });
  ev.push({ type: 'ENTER', selection: sel({}), zip: 'pending', picked: 'none', city: false, resume: false, quote: false });
  ev.push({ type: 'ENTER', selection: sel({}), zip: 'none', picked: 'none', city: false, resume: false, quote: true });
  for (const s of shapes.filter((x) => x.shape !== 'quote')) {
    ev.push({ type: 'ENTER', selection: sel({ service: s.service.slug }), zip: 'none', picked: 'service', city: false, resume: false, quote: false });
    ev.push({ type: 'ENTER', selection: sel({ service: s.service.slug }), zip: 'served', picked: 'service', city: true, resume: false, quote: false });
  }
  for (const p of [scoopPkg, ...oneTimePkgs.slice(0, 1)].filter(Boolean)) {
    ev.push({ type: 'ENTER', selection: sel({ service: p.service_slug, packageId: p.id }), zip: 'served', picked: 'package', city: true, resume: false, quote: false });
    ev.push({ type: 'ENTER', selection: sel({ service: p.service_slug, packageId: p.id }), zip: 'none', picked: 'package', city: false, resume: false, quote: false });
  }
  // Back from Stripe with a booking in the tab: weekly scooping and the catch-up answer; a job with a weekly follow-on.
  if (scoopPkg) ev.push({ type: 'ENTER', selection: sel({ service: CATCH_UP_SERVICE, packageId: scoopPkg.id, lastCleaned: 'month', deepClean: catchTier?.id ?? '' }), zip: 'none', picked: 'none', city: true, resume: true, quote: false });
  if (oneTier && scoopPkg) ev.push({ type: 'ENTER', selection: sel({ service: oneTier.service_slug, tierId: oneTier.id, addPlans: [scoopPkg.id], lastCleaned: 'month' }), zip: 'none', picked: 'none', city: true, resume: true, quote: false });
  // Yesterday's scooping customer arrives on a different service: the saved answer is not an answer.
  const turfPkg = catalog.packages.find((p) => p.service_slug === 'weekly-turf-maintenance');
  if (turfPkg) ev.push({ type: 'ENTER', selection: sel({ service: turfPkg.service_slug, packageId: turfPkg.id, lastCleaned: 'longer', deepClean: catchTier?.id ?? '', lane: 'payafter' }), zip: 'none', picked: 'none', city: true, resume: true, quote: false });

  for (const s of shapes) ev.push({ type: 'PICK_SERVICE', slug: s.service.slug, quote: s.shape === 'quote' });
  for (const s of shapes.filter((x) => x.shape !== 'quote')) {
    const sc = sizeChoices(catalog, s.service.slug);
    for (const p of ends(sc.packages)) ev.push({ type: 'PICK_PACKAGE', id: p.id });
    for (const t of ends([...sc.tiers.filter(priced), ...sc.once.filter(priced)])) ev.push({ type: 'PICK_TIER', id: t.id });
    for (const kind of ['add_on', 'follow_on']) {
      for (const r of offerRows(catalog, graph, s.service.slug, kind, priced)) {
        const rowTierIds = r.tiers.map((t) => t.id), rowPlanIds = r.plans.map((p) => p.id);
        if (kind === 'add_on') {
          for (const t of ends(r.tiers)) ev.push({ type: 'TOGGLE_ADDON', id: t.id, rowIds: rowTierIds });
          for (const p of ends(r.plans)) ev.push({ type: 'TOGGLE_PLAN', id: p.id, rowIds: rowPlanIds });
        } else for (const p of ends(r.plans)) ev.push({ type: 'SET_FOLLOW', id: p.id });
      }
    }
  }
  for (const key of ['this_week', 'two_weeks', 'month', 'longer']) ev.push({ type: 'ANSWER_LAST', key });
  for (const t of catalog.tiers.filter((x) => x.service_slug === 'one-time-dog-poop-cleanup' && !x.requires_quote && x.price_cents)) ev.push({ type: 'SET_DEEP', id: t.id });
  ev.push({ type: 'SET_DEEP', id: '' }, { type: 'SET_LANE', lane: 'prepay' }, { type: 'SET_LANE', lane: 'payafter' }, { type: 'CONTINUE' }, { type: 'QUOTE_EXIT' },
    { type: 'ZIP_RESULT', served: true, advance: true }, { type: 'ZIP_RESULT', served: true, advance: false }, { type: 'ZIP_RESULT', served: false, advance: false },
    { type: 'DATES', count: 4 }, { type: 'DATES', count: 0 }, { type: 'PICK_DAY' }, { type: 'GO_WAITLIST' }, { type: 'SUBMIT' },
    { type: 'AGREE', on: true }, { type: 'AGREE', on: false }, { type: 'CHECKED_OUT', mode: 'checkout' }, { type: 'CHECKED_OUT', mode: 'request' }, { type: 'JOINED' }, { type: 'BACK' });
  // Distinct by content.
  const seen = new Set();
  return ev.filter((e) => { const k = JSON.stringify(e); if (seen.has(k)) return false; seen.add(k); return true; });
}

/** The page's step for a state value. */
export const stepOf = (value) => (typeof value === 'string' ? value : Object.keys(value)[0]);
export const outcomeOf = (value) => (typeof value === 'object' && value.review ? (value.review === 'requestOnly' ? 'request' : 'pay') : null);
export const TERMINAL = new Set(['waitlisted', 'request', 'left']);

/**
 * What a state is allowed to be. Each rule has an id the negative controls aim at. A rule is a sentence about
 * the booking, answered by the SHARED module, never by the machine's own opinion of itself.
 */
export function violations(state, { derive, pricing }, catalog, policy) {
  const c = state.context, s = c.sel, step = stepOf(state.value), out = [];
  const b = derive.bookingOf(catalog, s, policy);
  if (s.lane === 'payafter' && b.quote && b.quote.ok && b.quote.extrasCents > 0) out.push('R1 pay-after chosen with something else on the first charge');
  const outcome = outcomeOf(state.value);
  if (step === 'review' && outcome === 'pay' && b.willRequest) out.push('R2 the review promises a payment and the booking would be taken as a request');
  if (step === 'review' && outcome === 'request' && !b.willRequest) out.push('R2b the review says request and the booking would be charged');
  if (['price', 'day', 'details', 'review'].includes(step) && ((b.quote && !b.quote.ok) || (b.isOneTime && !(b.oneTime && b.oneTime.ok)) || (!b.pkg && !b.isOneTime)))
    out.push('R3 a step that needs a priced booking has none');
  if ((s.lastCleaned || s.deepClean) && s.service !== pricing.CATCH_UP_SERVICE) out.push('R4 a "last cleaned" answer is kept for a service that does not ask it');
  if (['day', 'details', 'review'].includes(step) && derive.catchUpIsRequired(policy) && b.catchUp.kind === 'charge' && !b.extraTierIds.includes(b.catchUp.tier.id))
    out.push('R5 the catch-up the server will require is missing from the booking (the server answers 409)');
  if (step === 'waitlist' && c.history.length === 0) out.push('R6 the waitlist has no way back');
  return out;
}

/** Walk the machine from `boot` over the alphabet. Returns the whole graph and what is wrong with it. */
export function analyze({ machine, shared, catalog, policy, events, maxStates = 400000 }) {
  const key = (st) => {
    const c = st.context, s = c.sel;
    return JSON.stringify([st.value, c.history.at(-1) ?? '', s.service, s.packageId ? 1 : 0, s.tierId ? 1 : 0, s.addOns.length ? 1 : 0, s.addPlans.length, s.lastCleaned, s.deepClean ? 1 : 0, s.lane, c.city, c.zipPending, c.dates, c.startDate, c.agreed, c.exit]);
  };
  const adj = getAdjacencyMap(machine, { events: (st) => events.filter((e) => st.can(e)), serializeState: key, stopWhen: () => false });
  const keys = Object.keys(adj);
  if (keys.length > maxStates) throw new Error(`state space ${keys.length} exceeds ${maxStates}: the key is too fine`);
  const terminal = (k) => TERMINAL.has(stepOf(adj[k].state.value));
  // Reverse reachability from the terminals: whatever cannot be reached from a way out is a dead end.
  const rev = new Map(keys.map((k) => [k, []]));
  let edges = 0;
  for (const k of keys) for (const t of Object.values(adj[k].transitions)) { const to = key(t.state); edges++; rev.get(to)?.push(k); }
  const alive = new Set(keys.filter(terminal));
  const q = [...alive];
  while (q.length) for (const p of rev.get(q.pop()) ?? []) if (!alive.has(p)) { alive.add(p); q.push(p); }
  const deadEnds = keys.filter((k) => !alive.has(k));
  const visitedValues = new Set(keys.map((k) => { const v = adj[k].state.value; return typeof v === 'string' ? v : `${Object.keys(v)[0]}.${Object.values(v)[0]}`; }));
  const hits = {};
  for (const k of keys) for (const v of violations(adj[k].state, shared, catalog, policy)) { (hits[v] ??= []).push(k); }
  return { adj, keys, edges, deadEnds, visitedValues, hits, key, terminal };
}
