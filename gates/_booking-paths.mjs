/**
 * MODEL-BASED TEST GENERATION. Walks the shipped booking machine, takes the shortest path to every way out, and keeps
 * the fewest paths that cover the most (state, event) edges: a greedy cover, capped at PATHS. The result is plain data
 * (gates/booking-paths.generated.json) so a person can read what is tested and `gates/booking-machine.mjs` can fail
 * when the machine moves and the file does not. `gates/booking-paths.mjs` drives the real page with it.
 *
 * Only events a visitor can do in a browser are used: how the page opens is limited to a fresh visit, a service link
 * and a package-plus-ZIP link (a return from Stripe needs a seeded tab and is left to the machine gate).
 */
import { readFileSync, existsSync } from 'node:fs';
import { getShortestPaths } from '@xstate/graph';
import { stepOf, outcomeOf, TERMINAL } from './_booking-model.mjs';

export const PATHS = 32;
export const FILE = 'gates/booking-paths.generated.json';
export const readCommitted = () => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : null);

export function generate({ shared, machine, catalog, events, policy }) {
  const { sizeChoices, offerRows } = shared.derive;
  const { tierPrice, CATCH_UP_SERVICE } = shared.pricing;
  const graph = shared.graph.graphOf(catalog);
  const priced = (t) => tierPrice(t).kind === 'price';
  const svc = (slug) => catalog.services.find((s) => s.slug === slug);
  const browser = events.filter((e) => e.type !== 'ENTER' || (!e.resume && !e.quote && e.zip !== 'pending' && !(e.zip === 'none' && e.picked === 'package')
    && (e.picked === 'none' || (e.picked === 'service' && e.zip === 'none') || (e.picked === 'package' && e.zip === 'served' && e.selection.service === CATCH_UP_SERVICE))));
  // One selection per shape is plenty for a path; the machine gate covers every service.
  // A quote exit is one test of its own (a tier with no price); the machine gate walks every other quote door.
  const pick = browser.filter((e) => e.type !== 'QUOTE_EXIT' && (e.type !== 'SET_DEEP' || policy.cleanupPolicy !== 'required_beyond_two_weeks'));
  const key = (st) => { const c = st.context, s = c.sel; return JSON.stringify([st.value, c.history.at(-1) ?? '', s.service, s.packageId ? 1 : 0, s.tierId ? 1 : 0, s.addOns.length ? 1 : 0, s.addPlans.length, s.lastCleaned, s.lane, c.city, c.dates, c.agreed]); };
  const all = getShortestPaths(machine, { events: (st) => pick.filter((e) => st.can(e)), serializeState: key })
    .filter((p) => TERMINAL.has(stepOf(p.state.value)));

  /** What a person would look for on the page for this event. */
  const ui = (e) => {
    const label = (list, id) => list.find((x) => x.id === id);
    if (e.type === 'PICK_SERVICE') return { service: svc(e.slug)?.name, slug: e.slug };
    if (e.type === 'PICK_PACKAGE') { const p = catalog.packages.find((x) => x.id === e.id); return { text: p.short_label, service: p.service_slug }; }
    if (e.type === 'PICK_TIER') {
      const t = catalog.tiers.find((x) => x.id === e.id);
      const once = sizeChoices(catalog, t.service_slug).once.some((x) => x.id === e.id) && !sizeChoices(catalog, t.service_slug).tiers.some((x) => x.id === e.id);
      return { text: once ? 'Just one visit' : t.label, service: t.service_slug };
    }
    if (e.type === 'TOGGLE_ADDON' || e.type === 'TOGGLE_PLAN' || e.type === 'SET_FOLLOW') {
      const item = label(catalog.tiers, e.id) ?? label(catalog.packages, e.id);
      for (const kind of ['add_on', 'follow_on']) for (const base of catalog.services) {
        const row = offerRows(catalog, graph, base.slug, kind, priced).find((r) => r.other_slug === item.service_slug && (r.tiers.some((t) => t.id === e.id) || r.plans.some((p) => p.id === e.id)));
        if (row) return { row: row.other_slug, kind, text: item.short_label ?? item.label, single: row.tiers.length === 1 && !row.plans.length };
      }
    }
    if (e.type === 'SET_DEEP') return { text: e.id ? label(catalog.tiers, e.id)?.label : '' };
    return {};
  };
  const edgeKey = (path, i) => `${key(i ? path.steps[i - 1].state : path.steps[0].state)}|${JSON.stringify(path.steps[i].event)}`;
  const edgesOf = (p) => new Set(p.steps.map((_, i) => edgeKey(p, i)));
  const covered = new Set(), keep = [];
  // WHAT A TEST IS FOR: one path for each distinct kind of booking at each way out. The kind is the outcome, the shape
  // of the selection (a plan, or a one-time job), what is added to it, the catch-up answer and the lane. The shortest path
  // to each kind is kept; if there are more kinds than PATHS, the ways out are served in turn so none is crowded out.
  const kindOf = (p) => {
    const l = p.steps.at(-1).state, c = l.context, s = c.sel;
    const b = shared.derive.bookingOf(catalog, s, policy);
    return [stepOf(l.value), c.exit, b.isOneTime ? 'job' : b.pkg ? 'plan' : 'none', s.addOns.length ? 'addons' : '', s.addPlans.length ? 'plans' : '', b.catchUp.kind, b.lane, c.city ? '' : 'zip-asked', c.history.includes('zip') ? 'via-zip' : ''].join('|');
  };
  const shortestOf = new Map();
  for (const p of all) { const k = kindOf(p); const cur = shortestOf.get(k); if (!cur || p.steps.length < cur.steps.length) shortestOf.set(k, p); }
  const byOutcome = new Map();
  for (const [k, p] of [...shortestOf].sort((x, y) => x[1].steps.length - y[1].steps.length || (x[0] < y[0] ? -1 : 1))) {
    const o = k.split('|').slice(0, 2).join('|'); byOutcome.set(o, [...(byOutcome.get(o) ?? []), p]);
  }
  const queues = [...byOutcome.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map((x) => x[1]);
  while (keep.length < PATHS && queues.some((q) => q.length)) for (const q of queues) { if (q.length && keep.length < PATHS) keep.push(q.shift()); }
  for (const p of keep) edgesOf(p).forEach((k) => covered.add(k));

  const total = new Set(all.flatMap((p) => [...edgesOf(p)])).size;
  const paths = keep.map((p, n) => ({
    n: n + 1,
    steps: p.steps.filter((s) => s.event.type !== 'xstate.init').map((s) => ({
      event: s.event, ui: ui(s.event), step: stepOf(s.state.value), outcome: outcomeOf(s.state.value), exit: s.state.context.exit || null,
      selection: { service: s.state.context.sel.service, lane: s.state.context.sel.lane },
    })),
  }));
  return { policy: policy.cleanupPolicy, edges_covered: covered.size, edges_on_terminal_paths: total, paths };
}
