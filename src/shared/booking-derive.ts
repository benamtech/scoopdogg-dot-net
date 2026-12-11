/**
 * WHAT A BOOKING IS, DECIDED ONCE. Pure, like pricing.ts. `BookingFlow.tsx` reads it to draw the page,
 * `booking-machine.ts` reads it to guard its transitions, and `gates/booking-machine.mjs` reads it to
 * judge them, so none of the three can hold a private opinion about what is being bought.
 *
 * It holds no price and no copy. Money is `pricing.ts`; what goes with what is `service-graph.ts`.
 * It only answers: given what the visitor has chosen so far, which plan is it, what is on the first
 * charge, is it one visit or a subscription, may the card wait until after the first visit, and which
 * "when was the yard last cleaned" answer is still an answer.
 *
 * THE CATCH-UP ANSWER (the 409). `last_cleaned` used to be restored from session storage and posted
 * whatever service was booked, while the page decided the catch-up from the service the visitor chose
 * and the server from the service of the PLAN it priced. A one-time cleanup followed by a weekly
 * scooping plan is those two being different services: the page owed nothing, the server owed a
 * catch-up, and the booking was refused with "go back a step" on a screen that never asked the
 * question. `answerThatCounts` is now the only place that decides, and everything downstream (the
 * catch-up row, the extras, the posted body) reads it.
 */
import { quoteBooking, quoteOneTime, catchUpFor, CATCH_UP_SERVICE, type Catalog, type Package, type Quote, type OneTimeQuote, type CatchUp, type Tier } from './pricing.ts';
import { offeredWith, relate, type Graph } from './service-graph.ts';

export type Lane = 'prepay' | 'payafter';

/** Everything the visitor has chosen, as ids. The same shape the page keeps in state and saves to the tab. */
export type Selection = {
  service: string;
  packageId: string;
  tierId: string;
  /** One-time jobs added to the first visit, by tier id. */
  addOns: string[];
  /** Weekly plans added to this booking, by package id. */
  addPlans: string[];
  lastCleaned: string;
  deepClean: string;
  lane: Lane;
};

/** The two settings and one fact that change what a selection means. All rows or props, none typed here. */
export type Policy = { cleanupPolicy: string; payAfterOffered: boolean };

export const emptySelection: Selection = { service: '', packageId: '', tierId: '', addOns: [], addPlans: [], lastCleaned: '', deepClean: '', lane: 'prepay' };

/** A weekly plan a customer can also try once (his note: "per week or per visit"). Still a typed set:
 *  there is no row for it yet, so it is declared here, once, instead of inside the component. */
export const ONE_VISIT_TOO: ReadonlySet<string> = new Set(['weekly-yard-maintenance']);

/** Josue's rule: a yard more than a couple of weeks behind costs more, and the customer does not choose. */
export const catchUpIsRequired = (p: Policy) => p.cleanupPolicy === 'required_beyond_two_weeks';

/** After a one-time job, the first weekly plan added becomes the booking and the job its first-visit extra. */
export const planPackageId = (s: Pick<Selection, 'packageId' | 'tierId' | 'addPlans'>) => s.packageId || (s.tierId ? s.addPlans[0] ?? '' : '');
/** The plans that ride on the booking's own: all of them on a weekly booking, the rest after a one-time job. */
export const withPackageIds = (s: Pick<Selection, 'packageId' | 'addPlans'>) => (s.packageId ? s.addPlans : s.addPlans.slice(1));

/** One size of one service: choosing a size replaces its other sizes. Pure forms of the page's toggles. */
export const toggledTier = (addOns: string[], rowTierIds: string[], id: string) => {
  const others = addOns.filter((x) => !rowTierIds.includes(x));
  return addOns.includes(id) ? others : [...others, id];
};
export const toggledPlan = (addPlans: string[], rowPlanIds: string[], id: string) => {
  const others = addPlans.filter((x) => !rowPlanIds.includes(x));
  return addPlans.includes(id) ? others : [...others, id];
};
/** A follow-on is one plan or none. */
export const toggledFollow = (addPlans: string[], id: string) => (addPlans.includes(id) ? [] : [id]);

/** What the size step offers for a service, from rows. */
export function sizeChoices(catalog: Catalog, service: string) {
  const packages = catalog.packages.filter((p) => p.service_slug === service).sort((a, b) => a.sort_order - b.sort_order);
  const tiers = catalog.tiers.filter((t) => t.service_slug === service).sort((a, b) => a.sort_order - b.sort_order);
  const once = ONE_VISIT_TOO.has(service)
    ? packages.map((p) => catalog.tiers.find((t) => t.id === p.tier_id)).filter((t): t is Tier => Boolean(t))
    : [];
  return { packages, tiers, once };
}

/** What may be added, from the service graph: add-ons on this visit, follow-ons that keep the result going. */
export function offerRows(catalog: Catalog, graph: Graph, service: string, kind: 'add_on' | 'follow_on', priced: (t: Tier) => boolean) {
  return offeredWith(graph, service, kind).map((r) => ({
    ...r,
    tiers: catalog.tiers.filter((t) => t.service_slug === r.other_slug && priced(t)).sort((a, b) => a.sort_order - b.sort_order),
    plans: catalog.packages.filter((p) => p.service_slug === r.other_slug).sort((a, b) => a.sort_order - b.sort_order),
  })).filter((r) => r.tiers.length || r.plans.length);
}

/** The last-cleaned answer is what prices a first visit, so a plan cannot go on without it. */
export const lastCleanedAsked = (catalog: Catalog, service: string) =>
  service === CATCH_UP_SERVICE && catalog.tiers.some((t) => t.service_slug === 'one-time-dog-poop-cleanup' && !t.requires_quote && t.price_cents);

/** A row an add-on already chosen would repeat. It comes back if that add-on is taken off. */
export function repeatsChosen(catalog: Catalog, graph: Graph, addOns: string[], slug: string) {
  const chosen = addOns.map((id) => catalog.tiers.find((t) => t.id === id)?.service_slug).filter(Boolean) as string[];
  return chosen.some((c) => c !== slug && ['included', 'upgrade'].includes(relate(graph, c, slug).relation));
}

export type Booking = {
  pkg: Package | undefined;
  oneTime: OneTimeQuote | null;
  quote: Quote | null;
  isOneTime: boolean;
  extraTierIds: string[];
  withPackageIds: string[];
  /** The answer to "when was the yard last cleaned" that still means something, or ''. */
  lastCleaned: string;
  deepClean: string;
  catchUp: CatchUp;
  /** Cents on the first charge: a plan's first month, or a one-time job with its additions. */
  firstChargeCents: number | null;
  /** Cents the funnel records as THE price of the thing (monthly, not the promotional first month). */
  priceSeenCents: number | null;
  /** May the card wait until after the first visit: a plan, with nothing else on the first charge. */
  canPayAfter: boolean;
  /** The lane that is in force and the one posted. */
  lane: Lane;
  /** True when the page already knows the booking will be taken as a request, not a payment. */
  willRequest: boolean;
};

/**
 * The answer is an answer only when the plan being bought is the service the visitor chose and that
 * service is the one that asks. Anything else is a leftover from another visit or another service.
 */
export function answerThatCounts(catalog: Catalog, s: Selection): boolean {
  const pkg = catalog.packages.find((p) => p.id === planPackageId(s));
  return Boolean(pkg) && pkg!.service_slug === s.service && s.service === CATCH_UP_SERVICE;
}

export function bookingOf(catalog: Catalog, s: Selection, policy: Policy): Booking {
  const pkg = catalog.packages.find((p) => p.id === planPackageId(s));
  const counts = answerThatCounts(catalog, s);
  const lastCleaned = counts ? s.lastCleaned : '';
  const deepClean = counts ? s.deepClean : '';
  const catchUp = catchUpFor(catalog, s.service, lastCleaned);
  const extraTierIds = [...(deepClean ? [deepClean] : []), ...s.addOns, ...(s.tierId && s.addPlans.length ? [s.tierId] : [])];
  const withIds = withPackageIds(s);
  const oneTime = s.tierId ? quoteOneTime(catalog, s.tierId, pkg ? [] : s.addOns) : null;
  const quote = pkg ? quoteBooking(catalog, { packageId: pkg.id, extraTierIds, withPackageIds: withIds }) : null;
  const isOneTime = Boolean(s.tierId && !pkg);
  const okQuote = quote && quote.ok ? quote : null;
  const firstChargeCents = isOneTime ? (oneTime?.ok ? oneTime.cents : null) : (okQuote ? okQuote.firstChargeCents : null);
  const priceSeenCents = isOneTime ? (oneTime?.ok ? oneTime.cents : null) : (okQuote ? okQuote.monthlyCents : null);
  const canPayAfter = !isOneTime && policy.payAfterOffered && Boolean(okQuote) && !okQuote!.extrasCents;
  // Anything on the first charge beyond the plan means no pay-after (server/lib/booking.ts says why).
  const lane: Lane = s.lane === 'payafter' && !isOneTime && !(okQuote && okQuote.extrasCents) ? 'payafter' : 'prepay';
  return {
    pkg, oneTime, quote, isOneTime, extraTierIds, withPackageIds: withIds, lastCleaned, deepClean, catchUp,
    firstChargeCents, priceSeenCents, canPayAfter, lane,
    willRequest: catchUpIsRequired(policy) && catchUp.kind === 'quote',
  };
}

/**
 * The two values the page used to keep in step with effects: the catch-up tier under the required
 * policy (the customer does not choose it) and the lane (pay-after cannot coexist with extras).
 * The page and the machine both apply this, so they cannot settle differently.
 */
export function settle(catalog: Catalog, s: Selection, policy: Policy): Selection {
  let deepClean = s.deepClean;
  if (catchUpIsRequired(policy)) {
    const cu = bookingOf(catalog, s, policy).catchUp;
    deepClean = cu.kind === 'charge' ? cu.tier.id : '';
  }
  const next = { ...s, deepClean };
  const b = bookingOf(catalog, next, policy);
  const lane: Lane = next.lane === 'payafter' && b.quote && b.quote.ok && b.quote.extrasCents ? 'prepay' : next.lane;
  return { ...next, lane };
}
