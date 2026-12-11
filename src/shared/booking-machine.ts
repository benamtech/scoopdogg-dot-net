/**
 * THE BOOKING JOURNEY AS A STATECHART (xstate v5). Stage 3 of moving /book off hand-kept state:
 * today the machine runs in SHADOW inside BookingFlow.tsx (it hears the same events, draws nothing,
 * changes nothing, and reports a disagreement through `track`) and `gates/booking-machine.mjs`
 * enumerates every path through it.
 *
 * WRITTEN FROM THE CODE AS IT IS, not from the prototype in research/2026-11-02-scoopdogg-engine: the
 * steps, the history-stack Back, the price-before-ZIP order, add-ons and follow-ons from the service
 * graph, `addPlans`, `?resume=`, and a waitlist that has a Back button when it was reached from somewhere.
 * Where the page does something odd the machine does the same odd thing and the gate says so in words;
 * it does not tidy the page's behaviour on its own.
 *
 * NOTHING HERE IS TYPED KNOWLEDGE. What a booking is lives in `booking-derive.ts`, what goes with what in
 * `service-graph.ts`, every price in `pricing.ts`. The guards below only ask those modules.
 *
 * The machine is a pure function of (catalog, policy). It has no timers, no fetch and no DOM, so
 * `node` can walk all of it.
 */
import { setup, assign, and, stateIn } from 'xstate';
import { graphOf } from './service-graph.ts';
import { tierPrice, CATCH_UP_SERVICE, type Catalog } from './pricing.ts';
import {
  answerThatCounts, bookingOf, settle, offerRows, lastCleanedAsked, repeatsChosen, sizeChoices, toggledTier, toggledPlan, toggledFollow,
  emptySelection, type Policy, type Selection, type Lane,
} from './booking-derive.ts';

export type Step = 'service' | 'size' | 'price' | 'zip' | 'day' | 'details' | 'review' | 'waitlist' | 'waitlisted' | 'request';
export const STEPS: Step[] = ['service', 'size', 'price', 'zip', 'day', 'details', 'review', 'waitlist', 'waitlisted', 'request'];
/** Where the page left to: a quote page, or Stripe. The browser navigates away; nothing more is modelled. */
export type Exit = '' | 'quote' | 'stripe';
export type Dates = 'unknown' | 'some' | 'none';

export type Ctx = {
  sel: Selection;
  history: Step[];
  /** An area is known for the ZIP (the page's `city`). */
  city: boolean;
  dates: Dates;
  startDate: boolean;
  agreed: boolean;
  exit: Exit;
  /** A ZIP arrived in the URL that the generated map does not hold; the server's answer is awaited on the service step. */
  zipPending: boolean;
};

export type Ev =
  | { type: 'ENTER'; selection: Selection; zip: 'served' | 'pending' | 'none'; picked: 'package' | 'service' | 'none'; city: boolean; resume: boolean; quote: boolean }
  | { type: 'PICK_SERVICE'; slug: string; quote: boolean }
  | { type: 'PICK_PACKAGE'; id: string }
  | { type: 'PICK_TIER'; id: string }
  | { type: 'QUOTE_EXIT' }
  | { type: 'TOGGLE_ADDON'; id: string; rowIds: string[] }
  | { type: 'TOGGLE_PLAN'; id: string; rowIds: string[] }
  | { type: 'SET_FOLLOW'; id: string }
  | { type: 'ANSWER_LAST'; key: string }
  | { type: 'SET_DEEP'; id: string }
  | { type: 'SET_LANE'; lane: Lane }
  | { type: 'CONTINUE' }
  | { type: 'ZIP_RESULT'; served: boolean; advance: boolean }
  | { type: 'DATES'; count: number }
  | { type: 'PICK_DAY' }
  | { type: 'GO_WAITLIST' }
  | { type: 'SUBMIT' }
  | { type: 'AGREE'; on: boolean }
  | { type: 'CHECKED_OUT'; mode: 'checkout' | 'request' }
  | { type: 'JOINED' }
  | { type: 'BACK' };

type A = { context: Ctx; event: Ev };
const E = <T extends Ev['type']>(e: Ev, _t: T) => e as Extract<Ev, { type: T }>;

export function createBookingMachine(catalog: Catalog, policy: Policy) {
  const graph = graphOf(catalog);
  const priced = (t: { price_cents: number | null }) => tierPrice(t as never).kind === 'price';
  const addOnRows = (service: string) => offerRows(catalog, graph, service, 'add_on', priced as never);
  const followRows = (service: string) => offerRows(catalog, graph, service, 'follow_on', priced as never);
  const selNow = (c: Ctx) => bookingOf(catalog, c.sel, policy);

  const base = setup({
    types: { context: {} as Ctx, events: {} as Ev },
    guards: {
      // -- the rules the gate plants a fault in, so each is a named guard or action --
      laneAllowed: ({ context, event }) => { const e = E(event, 'SET_LANE'); return e.lane === 'prepay' || selNow(context).canPayAfter; },
      isRequest: ({ context }) => selNow(context).willRequest,
      hasPrev: ({ context }) => context.history.length > 0,
      canJoin: () => true,
      /** The page's button is disabled until the box is ticked wherever there are renewal terms (a plan); a one-time job has none. */
      consentGiven: ({ context }) => context.agreed || selNow(context).isOneTime,
      canPickDay: ({ context }) => context.dates === 'some',
    },
    actions: {
      /** The catch-up tier under the required policy, and pay-after vs extras: one shared function. */
      settle: assign(({ context }) => ({ sel: settle(catalog, context.sel, policy) })),
      /** A restored selection keeps an answer to "when was the yard last cleaned" only for the service that asks. */
      normalizeEntry: assign(({ context }) => ({
        sel: context.sel.service === CATCH_UP_SERVICE ? context.sel : { ...context.sel, lastCleaned: '', deepClean: '' },
      })),
    },
  });

  const push = (from: Step) => assign({ history: ({ context }: { context: Ctx }) => [...context.history, from] });
  /** Back is the page's history stack: pop, and return to what was there. */
  const backTo = () => STEPS.map((to) => ({
    guard: and(['hasPrev', ({ context }: { context: Ctx }) => context.history.at(-1) === to]),
    target: `#booking.${to}`,
    actions: [assign({ history: ({ context }: { context: Ctx }) => context.history.slice(0, -1) })],
  }));

  const reset = assign({ sel: ({ context, event }: { context: Ctx; event: Ev }): Selection => ({ ...emptySelection, lane: context.sel.lane, service: E(event, 'PICK_SERVICE').slug }) });
  /** How the page opens: which step, with what behind it. Mirrors the restore effect in BookingFlow. */
  const open = (when: (e: Extract<Ev, { type: 'ENTER' }>) => boolean, target: string, history: Step[], city?: boolean) => ({
    guard: ({ event }: { event: Ev }) => when(E(event, 'ENTER')),
    target,
    actions: [assign({ sel: ({ event }: { event: Ev }) => E(event, 'ENTER').selection, city: ({ event }: { event: Ev }) => city ?? E(event, 'ENTER').city, history, zipPending: ({ event }: { event: Ev }) => E(event, 'ENTER').zip === 'pending' }), 'normalizeEntry' as const, 'settle' as const],
  });
  const withSel = (target: string | undefined, patch: (c: Ctx, e: any) => Partial<Selection>, from?: Step) => ({
    ...(target ? { target } : {}),
    actions: [
      ...(from && target ? [push(from)] : []),
      assign({ sel: ({ context, event }: { context: Ctx; event: Ev }) => ({ ...context.sel, ...patch(context, event) }) }),
      'settle' as const,
    ],
  });

  // The transition tables are loosely typed on purpose: xstate's per-event inference rejects shared transition
  // helpers, and the machine's public types (Ctx, Ev) are fixed by `setup` above.
  const config: any = {
    id: 'booking',
    initial: 'boot',
    context: { sel: emptySelection, history: [], city: false, dates: 'unknown', startDate: false, agreed: false, exit: '', zipPending: false } as Ctx,
    states: {
      boot: {
        on: {
          ENTER: [
            { guard: ({ event }: A) => E(event, 'ENTER').quote, target: 'left', actions: assign({ exit: 'quote' as Exit }) },
            { ...open((e) => e.resume, 'review', ['service', 'size', 'price', 'day', 'details']), actions: [assign({ sel: ({ event }: A) => E(event, 'ENTER').selection, city: ({ event }: A) => E(event, 'ENTER').city, history: ['service', 'size', 'price', 'day', 'details'] as Step[], startDate: true, agreed: false }), 'normalizeEntry', 'settle'] },
            // A ZIP on the map is answered at once; one it does not hold waits for the server.
            open((e) => e.zip === 'served' && e.picked === 'package', 'price', ['service'], true),
            open((e) => e.zip === 'served' && e.picked === 'service', 'size', ['service'], true),
            open((e) => e.zip === 'served', 'service', [], true),
            open((e) => e.zip === 'pending', 'service', []),
            open((e) => e.picked === 'package', 'price', ['service']),
            open((e) => e.picked === 'service', 'size', ['service']),
            open(() => true, 'service', []),
          ],
        },
      },

      service: {
        on: {
          PICK_SERVICE: [
            { guard: ({ event }: A) => E(event, 'PICK_SERVICE').quote, target: 'left', actions: [reset, assign({ exit: 'quote' as Exit })] },
            { target: 'size', actions: [push('service'), reset, 'settle'] },
          ],
          ZIP_RESULT: [
            { guard: ({ context, event }: A) => context.zipPending && !E(event, 'ZIP_RESULT').served, target: 'waitlist', actions: [push('service'), assign({ city: false, zipPending: false })] },
            { guard: ({ context, event }: A) => context.zipPending && E(event, 'ZIP_RESULT').advance && Boolean(context.sel.packageId || context.sel.tierId), target: 'day', actions: [push('service'), assign({ city: true, zipPending: false })] },
            { guard: ({ context }: A) => context.zipPending, actions: assign({ city: true, zipPending: false }) },
          ],
        },
      },

      size: {
        on: {
          PICK_PACKAGE: { guard: ({ context, event }: A) => sizeChoices(catalog, context.sel.service).packages.some((p) => p.id === E(event, 'PICK_PACKAGE').id), ...withSel('price', (_c: Ctx, e: any) => ({ packageId: e.id, tierId: '' }), 'size') },
          PICK_TIER: {
            guard: ({ context, event }: A) => { const id = E(event, 'PICK_TIER').id; const sc = sizeChoices(catalog, context.sel.service); return [...sc.tiers, ...sc.once].some((t) => t.id === id && priced(t)); },
            ...withSel('price', (_c: Ctx, e: any) => ({ tierId: e.id, packageId: '' }), 'size'),
          },
          QUOTE_EXIT: { target: 'left', actions: assign({ exit: 'quote' as Exit }) },
          BACK: backTo(),
        },
      },

      price: {
        on: {
          TOGGLE_ADDON: { guard: ({ context, event }: A) => addOnRows(context.sel.service).some((r) => r.tiers.some((t) => t.id === E(event, 'TOGGLE_ADDON').id) && !repeatsChosen(catalog, graph, context.sel.addOns, r.other_slug)), ...withSel(undefined, (c: Ctx, e: any) => ({ addOns: toggledTier(c.sel.addOns, e.rowIds, e.id) })) },
          TOGGLE_PLAN: { guard: ({ context, event }: A) => addOnRows(context.sel.service).some((r) => r.plans.some((p) => p.id === E(event, 'TOGGLE_PLAN').id)), ...withSel(undefined, (c: Ctx, e: any) => ({ addPlans: toggledPlan(c.sel.addPlans, e.rowIds, e.id) })) },
          SET_FOLLOW: { guard: ({ context, event }: A) => followRows(context.sel.service).some((r) => r.plans.some((p) => p.id === E(event, 'SET_FOLLOW').id)), ...withSel(undefined, (c: Ctx, e: any) => ({ addPlans: toggledFollow(c.sel.addPlans, e.id) })) },
          ANSWER_LAST: { guard: ({ context }: A) => context.sel.service === CATCH_UP_SERVICE, ...withSel(undefined, (_c: Ctx, e: any) => ({ lastCleaned: e.key, ...(e.key === 'this_week' || e.key === 'two_weeks' ? { deepClean: '' } : {}) })) },
          SET_DEEP: { guard: ({ context }: A) => context.sel.service === CATCH_UP_SERVICE, ...withSel(undefined, (c: Ctx, e: any) => ({ deepClean: c.sel.deepClean === e.id ? '' : e.id })) },
          SET_LANE: { guard: 'laneAllowed', ...withSel(undefined, (_c: Ctx, e: any) => ({ lane: e.lane })) },
          CONTINUE: [
            { guard: ({ context }: A) => lastCleanedAsked(catalog, context.sel.service) && !context.sel.lastCleaned },
            { guard: ({ context }: A) => context.city, target: 'day', actions: push('price') },
            { target: 'zip', actions: push('price') },
          ],
          BACK: backTo(),
        },
      },

      zip: {
        on: {
          ZIP_RESULT: [
            { guard: ({ event }: A) => !E(event, 'ZIP_RESULT').served, target: 'waitlist', actions: [push('zip'), assign({ city: false })] },
            { guard: ({ context, event }: A) => E(event, 'ZIP_RESULT').advance && Boolean(context.sel.packageId || context.sel.tierId), target: 'day', actions: [push('zip'), assign({ city: true })] },
            { actions: assign({ city: true }) },
          ],
          BACK: backTo(),
        },
      },

      day: {
        entry: assign({ dates: 'unknown' as Dates }),
        on: {
          DATES: { actions: assign({ dates: ({ event }: A) => (E(event, 'DATES').count > 0 ? 'some' : 'none') as Dates }) },
          PICK_DAY: { guard: 'canPickDay', target: 'details', actions: [push('day'), assign({ startDate: true })] },
          GO_WAITLIST: { guard: ({ context }: A) => context.dates === 'none', target: 'waitlist', actions: push('day') },
          BACK: backTo(),
        },
      },

      details: { on: { SUBMIT: { target: 'review', actions: push('details') }, BACK: backTo() } },

      review: {
        // The screen is told which of two outcomes it is, so it cannot promise a charge that will not happen.
        initial: 'decide',
        states: {
          decide: { always: [{ guard: 'isRequest', target: 'requestOnly' }, { target: 'payable' }] },
          payable: {},
          requestOnly: {},
        },
        on: {
          AGREE: { actions: assign({ agreed: ({ event }: A) => E(event, 'AGREE').on }) },
          CHECKED_OUT: [
            { guard: and(['consentGiven', ({ event }: A) => E(event, 'CHECKED_OUT').mode === 'request']), target: 'request', actions: push('review') },
            { guard: and(['consentGiven', stateIn({ review: 'payable' }), ({ event }: A) => E(event, 'CHECKED_OUT').mode === 'checkout']), target: 'left', actions: assign({ exit: 'stripe' as Exit }) },
          ],
          BACK: backTo(),
        },
      },

      waitlist: { on: { JOINED: { guard: 'canJoin', target: 'waitlisted', actions: push('waitlist') }, BACK: backTo() } },
      waitlisted: { type: 'final' },
      request: { type: 'final' },
      left: { type: 'final' },
    },
  };
  return base.createMachine(config);
}

/** The page's step for a machine state: `review.payable` is still `review`. */
export const stepOf = (value: unknown): Step | 'boot' | 'left' => (typeof value === 'string' ? value : Object.keys(value as object)[0]) as Step;
export const reviewOutcome = (value: unknown): 'pay' | 'request' | null => {
  const v = value as { review?: string };
  return v && typeof v === 'object' && v.review ? (v.review === 'requestOnly' ? 'request' : 'pay') : null;
};

/** One short string for "do the page and the machine hold the same booking". Only what changes money or step. */
export const signature = (catalog: Catalog, policy: Policy, s: Selection) => {
  const b = bookingOf(catalog, s, policy);
  return JSON.stringify([s.service, b.pkg?.id ?? '', s.tierId, [...s.addOns].sort(), s.addPlans, b.lastCleaned, b.deepClean, b.lane, b.firstChargeCents]);
};
export { answerThatCounts };
