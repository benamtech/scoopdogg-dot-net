/**
 * Every path through the booking journey, enumerated: no dead end, no unreachable step, no state the rules forbid.
 *
 *   node gates/booking-machine.mjs
 *
 * Walks the SHIPPED machine (src/shared/booking-machine.ts) with @xstate/graph, over an event alphabet built from the
 * catalog rows and the service graph, under both settings of `booking.initial_cleanup_policy`. Then judges every state it
 * reached against rules answered by the shared booking module (src/shared/booking-derive.ts):
 *
 *   R1 pay-after with something else on the first charge      R4 a stale "last cleaned" answer for a service that does not ask
 *   R2 a review that promises payment on a request (and R2b)  R5 the catch-up the server demands is missing (the 409)
 *   R3 a step that needs a priced booking has none            R6 a waitlist with no way back
 *
 * NEGATIVE CONTROLS plant one of each fault in a copy of the machine (`machine.provide`) and prove the gate goes red; a
 * walker that never says no has proved nothing. The generated test tier is checked for staleness here too: if the machine
 * changed, `node gates/booking-paths.mjs --write` regenerates gates/booking-paths.generated.json.
 */
import { assign } from 'xstate';
import { compileServer, cleanupCompile } from './_compile.mjs';
import { loadCatalog, alphabet, analyze, stepOf } from './_booking-model.mjs';

let pass = 0, fail = 0;
const check = (c, w, d = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${w}${d ? ` — ${d}` : ''}`); };
const t0 = Date.now();

const out = compileServer();
const at = (f) => import(`${out}/src/shared/${f}.js`);
const shared = { derive: await at('booking-derive'), pricing: await at('pricing'), graph: await at('service-graph') };
const { createBookingMachine, STEPS } = await at('booking-machine');
const catalog = loadCatalog();
const rules = { required: 'required_beyond_two_weeks', optional: 'offer_optional' };
const policyOf = (name) => ({ cleanupPolicy: rules[name], payAfterOffered: true });
const events = alphabet({ shared, catalog });
console.log(`  note  ${events.length} events, ${catalog.services.length} services, ${catalog.relations.length} service-graph rows`);

const reached = new Set();
const real = {};
for (const name of Object.keys(rules)) {
  const policy = policyOf(name);
  const machine = createBookingMachine(catalog, policy);
  const a = analyze({ machine, shared, catalog, policy, events });
  real[name] = a;
  a.visitedValues.forEach((v) => reached.add(v));
  console.log(`  note  ${name}: ${a.keys.length} states, ${a.edges} transitions`);
  check(a.deadEnds.length === 0, `${name}: no dead end (every state can still reach a way out)`, a.deadEnds.slice(0, 2).join(' | '));
  check(Object.keys(a.hits).length === 0, `${name}: no state the rules forbid`, Object.entries(a.hits).map(([r, ks]) => `${r} x${ks.length}`).join('; '));
}
const WANT = [...STEPS, 'boot', 'left', 'review.payable', 'review.requestOnly'];
const nodeNames = WANT.filter((n) => !['review'].includes(n));
const unreachable = nodeNames.filter((n) => !reached.has(n));
check(unreachable.length === 0, 'every step and both review outcomes are reachable', unreachable.join(', '));
check(real.required.visitedValues.has('review.requestOnly'), 'a catch-up quote reaches the request-only review under the required policy');
check(!real.optional.visitedValues.has('review.requestOnly'), 'the optional policy never reaches it');

// ---- NEGATIVE CONTROLS: a machine with one planted fault must be refused, by the rule aimed at ----
const noop = assign(({ context }) => ({ sel: context.sel }));
const planted = (name, policyName, provide, expect) => {
  const policy = policyOf(policyName);
  const m = createBookingMachine(catalog, policy).provide(provide);
  const a = analyze({ machine: m, shared, catalog, policy, events });
  const seen = new Set(); a.visitedValues.forEach((v) => seen.add(v));
  const got = expect === 'dead' ? a.deadEnds.length > 0 : expect === 'unreachable' ? WANT.filter((n) => n !== 'review' && !seen.has(n)).length > 0
    : Object.keys(a.hits).some((r) => r.startsWith(expect));
  check(got, `NEGATIVE CONTROL: ${name} is refused`, expect === 'dead' ? `${a.deadEnds.length} dead-end states` : expect === 'unreachable' ? 'a step became unreachable' : `${expect} x${(Object.entries(a.hits).find(([r]) => r.startsWith(expect)) ?? [0, []])[1].length}`);
};
planted('a waitlist that cannot be left or joined (a shrug, the thing no-dead-end.mjs exists for)', 'required', { guards: { hasPrev: () => false, canJoin: () => false } }, 'dead');
planted('a day that can never be picked, so no booking is ever reviewed', 'required', { guards: { canPickDay: () => false } }, 'unreachable');
planted('pay-after allowed beside extras', 'optional', { guards: { laneAllowed: () => true }, actions: { settle: noop } }, 'R1');
planted('a review that promises payment on a request', 'required', { guards: { isRequest: () => false } }, 'R2');
planted('a "last cleaned" answer kept for another service', 'required', { actions: { normalizeEntry: noop } }, 'R4');
planted('a catch-up the server will demand but the booking omits (409)', 'required', { actions: { settle: noop } }, 'R5');

// ---- the 32-path tier must be the one the machine would generate now ----
const { generate, readCommitted } = await import('./_booking-paths.mjs');
const fresh = generate({ shared, machine: createBookingMachine(catalog, policyOf('required')), catalog, events, policy: policyOf('required') });
const committed = readCommitted();
check(committed && JSON.stringify(committed.paths) === JSON.stringify(fresh.paths), `the committed ${fresh.paths.length}-path test tier is current`, committed ? 'regenerate with: node gates/booking-paths.mjs --write' : 'gates/booking-paths.generated.json is missing');

cleanupCompile(out);
console.log(`  note  ${((Date.now() - t0) / 1000).toFixed(0)} s`);
console.log(`RESULT: ${pass} passed, ${fail} failed`);
void stepOf;
process.exit(fail ? 1 : 0);
