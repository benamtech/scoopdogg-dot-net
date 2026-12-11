/**
 * The booking journey (P16). ZIP in, every service, two ways to pay.
 *
 * WHAT CHANGED AND WHY, because the shape of this file is an argument:
 *
 *  - THE FIRST QUESTION IS FIVE DIGITS (P16 §2). It was a street address, a city dropdown and an
 *    optional ZIP resolved by a 30-entry constant at line 49 of this file - client-side only, no
 *    provenance, no server reader. That constant is gone. The map now comes from rows with a
 *    source on them (migration 020) and the server answers the same question the browser does.
 *
 *  - A ZIP WE KNOW AND DO NOT SERVE IS NOT A SHRUG. It gets the honest sentence and a waitlist
 *    row, which is how the next route day gets chosen with evidence (P19 §4).
 *
 *  - ALL ELEVEN SERVICES BOOK (P16 §3), in three shapes: a recurring plan, a one-time job, or a
 *    quote. It booked four. The two biggest tickets in the catalog were a link to /contact.
 *
 *  - A SERVICE THAT ARRIVES IN THE URL IS HONOURED (2026-10-02). Every service card, every
 *    service page's ZIP card and the closing band send `?service=<slug>`, and until this date
 *    nothing read it: the visitor who pressed "Book pressure washing" was shown the ZIP step and
 *    then a list of eleven services with nothing chosen. It was a writer with no reader, measured
 *    on the preview across all eleven. Now the service is chosen on arrival, the ZIP step says
 *    which service it is for, and the picker is skipped — Back still reaches it.
 *    `gates/entry-params.mjs` holds every parameter a page writes to a reader here.
 *
 *  - TWO LANES AT THE PRICE STEP (P16 §5). Prepay is the default; pay-after-the-first-visit is
 *    what keeps faith with the "No credit card required" the live site has promised for years.
 *    Lane B prints the ACTUAL DATE of the first charge, never "later".
 *
 *  - IT WRITES DOWN WHAT HAPPENS. Every step reports itself to /api/booking/track, which is the
 *    whole of the analytics on this site and the reason the growth board can see anything at all.
 *    A failed track never blocks a booking.
 *
 * The island still restores from sessionStorage and adopts anything typed before hydration (the
 * Summit lesson: a client:load controlled input erases pre-hydration typing).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { createActor, type Actor } from 'xstate';
import { graphOf } from '../../shared/service-graph';
import { bookableServices, formatCents, tierPrice, weeklyCents, planNames, LAST_CLEANED, CATCH_UP_SERVICE, type Catalog, type Tier } from '../../shared/pricing';
import { bookingOf, settle, offerRows as offerRowsOf, lastCleanedAsked as asksLastCleaned, repeatsChosen, toggledTier, toggledPlan, toggledFollow, catchUpIsRequired, ONE_VISIT_TOO, type Selection, type Policy } from '../../shared/booking-derive';
import { createBookingMachine, stepOf, signature, type Ev } from '../../shared/booking-machine';
import { renewalTerms } from '../../shared/consent';
import { gaClientId, gaLead, gaSessionId } from '../../lib/ga';

type Area = { slug: string; name: string; market: string; bookable: boolean };
type ServiceInfo = { slug: string; name: string; what_includes: string[]; kind: string; related_slugs: string[] };
type Props = {
  catalog: Catalog;
  areas: Area[];
  marketLabels: Record<string, string>;
  services: ServiceInfo[];
  /** Generated from rows at build time (scripts/pull-catalog.mjs). One writer, one reader. */
  zipMap: Record<string, string>;
  phone: string;
  phoneHref: string;
  demo: boolean;
  guarantee: string | null;
  lanesEnabled: string;
  /** `business.email` — the cancellation route that needs no login, §17602(c)(1). A row. */
  businessEmail: string;
  /** `business.name`. A row. */
  businessName: string;
  /**
   * `booking.initial_cleanup_policy`. `required_beyond_two_weeks` is Josue's rule: a yard more
   * than a couple of weeks behind costs more, because the weekly price assumes a weekly yard.
   * `offer_optional` is what the funnel did before 2026-09-19 and is still a valid value.
   */
  cleanupPolicy: string;
  /**
   * `booking.payafter_charge_offset_days`. The browser used to add exactly one day here while
   * the server read this setting — harmless while it was 1, and the day somebody changed it the
   * review step would have printed one date and Stripe charged on another. Since step 6 the
   * consent sentence carries that date, so the two disagreeing now refuses the booking outright
   * rather than printing a wrong date: a louder failure for the same latent bug.
   */
  payafterOffsetDays: number;
};

type Step = 'zip' | 'service' | 'size' | 'price' | 'day' | 'details' | 'review' | 'waitlist' | 'waitlisted' | 'request';
type DateOption = { date: string; weekday: number; label: string; full: boolean };
type Lane = 'prepay' | 'payafter';

const STORE = 'sd-booking-v2';

/** What each job is, in the words customers use in their own lead notes (2026-11-01 evidence). */
const HINT: Record<string, string> = {
  'weekly-pooper-scooper-service': 'Weekly pickup, same day every week',
  'one-time-dog-poop-cleanup': 'Before a party or a move, or when it got away from you',
  'weekly-turf-maintenance': 'Weekly turf care: debris, leaves, sanitizing, odor',
  'turf-deep-clean': 'A one-time reset for turf that smells or looks tired',
  'yard-deep-clean': 'Overgrown grass yard? One visit, one price',
  'weekly-yard-maintenance': 'Mow, blow, debris and leaves, every week',
  'kitty-litter-exchange': 'We clean the box and the area around it',
  'kitty-litter-robot-cleaning': 'Deep clean and careful technical maintenance',
  'dog-run-cleanups': 'Side yards, gravel runs and dog areas',
  'cat-tree-cleaning': 'Hair, odor and dust off the cat tree',
  'pressure-washing': 'Patios and concrete, after the waste is gone',
};
const SIZE_QUESTION: Record<string, string> = {
  'weekly-pooper-scooper-service': 'How many dogs do you have?',
  'weekly-turf-maintenance': 'How big is your yard?',
  'weekly-yard-maintenance': 'Which best describes your yard?',
  'kitty-litter-exchange': 'How many litter boxes?',
  'one-time-dog-poop-cleanup': 'How much has built up?',
  'turf-deep-clean': 'How big is your turf?',
  'yard-deep-clean': 'How big is your yard?',
  'dog-run-cleanups': 'How big is the run?',
  'cat-tree-cleaning': 'How many cat trees?',
  'pressure-washing': 'How big is the area?',
  'kitty-litter-robot-cleaning': 'How many Litter-Robots?',
};
const DEEP_CLEAN = 'one-time-dog-poop-cleanup';

/** Five digits out of whatever was typed or pasted. An address still works. */
const zipIn = (text: string) => (/\b(\d{5})\b/.exec(String(text ?? '')) ?? [])[1] ?? '';

export default function BookingFlow(props: Props) {
  const { catalog, areas, zipMap } = props;
  // THE PRICE COMES BEFORE THE ZIP (2026-11-01). Of 14 real referred sessions, 7 ended at a ZIP box
  // before seeing any price. Prices do not depend on the ZIP, so it is asked only to find the days.
  const [step, setStep] = useState<Step>('service');
  const [history, setHistory] = useState<Step[]>([]);
  const [zip, setZip] = useState('');
  const [city, setCity] = useState('');            // area slug, resolved from the ZIP
  const [cityName, setCityName] = useState('');
  const [address, setAddress] = useState('');
  const [service, setService] = useState('');
  const [packageId, setPackageId] = useState('');
  const [tierId, setTierId] = useState('');        // a one-time job
  const [lastCleaned, setLastCleaned] = useState('');
  const [deepClean, setDeepClean] = useState('');
  /**
   * One-time jobs added to the FIRST visit. Tier ids, priced by the same quoteBooking() the
   * server re-runs, so the browser cannot invent a total.
   *
   * WHY HERE AND NOT AFTER. P14 §A2 lever 3 said "add-on attach happens HERE, not after", and
   * only the catch-up ever used it. The partitioned-pricing literature (Morwitz, Greenleaf &
   * Johnson 1998, and the 2018 meta-analysis) is specific about the shape that works: itemising
   * a secondary component raises the attention paid to it and raises demand — but it lowers
   * recalled total cost, and perceived price COMPLEXITY lowers fairness perception. So the rule
   * this UI follows is: itemise each addition, and never let the running total leave the screen.
   * The sticky bar at the bottom of this component is that total, and it already existed.
   */
  const [addOns, setAddOns] = useState<string[]>([]);
  /**
   * WEEKLY PLANS ADDED TO THIS BOOKING, by package id. On a weekly plan they share its visit, as a
   * second line on the same subscription. After a one-time job the first one becomes the booking and
   * the job its first-visit extra. What may be added comes from the service graph and quoteBooking()
   * prices it, on the page and on the server alike.
   */
  const [addPlans, setAddPlans] = useState<string[]>([]);
  /** The one add-on row showing its sizes. Everything else stays a single line. */
  const [openAddOn, setOpenAddOn] = useState('');
  /** The add-on a visitor arrived for or picked first, to show it chosen at the price step. */
  const [wantAddOn, setWantAddOn] = useState('');
  /** The services of the moment a customer chose, shown first and marked on the price step. */
  const [wantSet, setWantSet] = useState<string[]>([]);
  const [laneChoice, setLane] = useState<Lane>('prepay');
  const [dates, setDates] = useState<DateOption[] | null>(null);
  const [datesFailed, setDatesFailed] = useState(false);
  const [startDate, setStartDate] = useState('');
  const [firstChargeOn, setFirstChargeOn] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [gate, setGate] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [unserved, setUnserved] = useState('');
  const [requestInfo, setRequestInfo] = useState<{ start: string } | null>(null);
  /**
   * §17602(a)(4). Express affirmative consent to the renewal terms, separate from the rest of
   * the transaction — so it is its own piece of state, it starts false, and it is deliberately
   * NOT restored from sessionStorage with everything else: a consent recovered from a previous
   * tab is a record of a click nobody can point to.
   */
  const [agreed, setAgreed] = useState(false);
  /**
   * SMS CONSENT, separate from the booking itself and deliberately not restored from
   * sessionStorage: a consent recovered from an earlier tab is a record of a click nobody can
   * point to. The email is used to confirm the booking and, if the booking is abandoned after a
   * price, for one follow-up. The phone is texted only when this box is ticked.
   */
  const [smsConsent, setSmsConsent] = useState(false);
  const idem = useRef<string>('');
  const zipRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const restored = useRef(false);
  /**
   * The page of this site the visitor came from, and the control they used there: the `from`
   * label a ZIP box carries, or nothing for a button. Sent once, with the first step, and read
   * by the growth board (`by_entry`). A path only — never a query string.
   */
  const cameFrom = useRef<{ entry: string | null; control: string | null }>({ entry: null, control: null });
  /** The service named in the URL the visitor arrived on. Not restored from a previous tab. */
  const [entryService, setEntryService] = useState('');


  /**
   * The referrer host this session arrived on, written once by the layout's inline script and
   * read here. Not recomputed from `document.referrer`: by the time the booking island mounts,
   * the referrer is usually this site's own previous page, and every channel would read direct.
   */
  const sessionSource = () => { try { return sessionStorage.getItem('sd_src') || null; } catch { return null; } };
  /**
   * The page the session landed on, written once by Base.astro (`sd_entry`). Falls back to the
   * same-site page the booking island was opened from. This is the `entry` that travels into
   * Checkout metadata, so a payment can be traced to the page that started it.
   */
  const entryPage = () => {
    try { return sessionStorage.getItem('sd_entry') || cameFrom.current.entry || null; } catch { return cameFrom.current.entry; }
  };

  // ---- the funnel's own measurement. Never blocks anything, never throws. ----
  const track = (stepName: string, extra: Record<string, unknown> = {}) => {
    if (!idem.current) return;
    try {
      fetch('/api/booking/track', {
        method: 'POST', headers: { 'content-type': 'application/json' }, keepalive: true,
        body: JSON.stringify({ session_id: idem.current, step: stepName, source: sessionSource(), postal_code: zip || null, area_slug: city || null, city_name: cityName || null, ...extra }),
      }).catch(() => {});
    } catch { /* measurement is never load-bearing */ }
  };

  // ---- restore: URL first (the hero form posts here), then this tab's saved progress ----
  useEffect(() => {
    const url = new URL(window.location.href);
    let saved: Record<string, any> = {};
    try { saved = JSON.parse(sessionStorage.getItem(STORE) || '{}'); } catch { /* fresh */ }
    idem.current = saved.idem || crypto.randomUUID();
    try {
      const ref = document.referrer ? new URL(document.referrer) : null;
      cameFrom.current = {
        entry: ref && ref.host === location.host && ref.pathname !== location.pathname ? ref.pathname : null,
        control: url.searchParams.get('from'),
      };
    } catch { /* measurement is never load-bearing */ }
    const typed = zipRef.current?.value ?? '';
    const fromUrl = url.searchParams.get('zip') || url.searchParams.get('address') || '';
    const z = zipIn(fromUrl) || zipIn(typed) || saved.zip || '';
    setZip(z);
    setAddress(saved.address || (zipIn(fromUrl) ? '' : fromUrl));
    for (const [k, set] of [['name', setName], ['email', setEmail], ['phone', setPhone], ['gate', setGate], ['notes', setNotes], ['lastCleaned', setLastCleaned], ['deepClean', setDeepClean], ['service', setService], ['packageId', setPackageId], ['tierId', setTierId]] as const) {
      if (saved[k]) (set as (v: string) => void)(saved[k]);
    }
    if (saved.lane === 'payafter') setLane('payafter');
    restored.current = true;

    const pkgSlug = url.searchParams.get('package');
    const pkg = pkgSlug ? catalog.packages.find((p) => p.slug === pkgSlug && !props.services.some((s) => s.slug === p.service_slug && s.kind === 'addon')) : undefined;
    if (pkg) { setService(pkg.service_slug); setPackageId(pkg.id); setTierId(''); }

    // The service the visitor pressed a button for. A package outranks it (it names a service
    // already); an unknown slug is ignored and the picker is shown as before.
    // BACK FROM STRIPE. Checkout's cancel link says `resume`; everything chosen is in this tab, so the
    // customer returns to their review with add-ons and day intact instead of starting again.
    if (url.searchParams.get('resume') && saved.service && saved.startDate) {
      const s = saved as unknown as { service: string; packageId?: string; tierId?: string; addOns?: string[]; addPlans?: string[]; startDate: string; city?: string; cityName?: string };
      setService(s.service); setPackageId(s.packageId || ''); setTierId(s.tierId || '');
      setAddOns(s.addOns || []); setAddPlans(s.addPlans || []); setStartDate(s.startDate);
      if (s.city) { setCity(s.city); setCityName(s.cityName || ''); }
      setHistory(['service', 'size', 'price', 'day', 'details']); setStep('review');
      shadowStart({ service: s.service, packageId: s.packageId || '', tierId: s.tierId || '', addOns: s.addOns || [], addPlans: s.addPlans || [], lastCleaned: saved.lastCleaned || '', deepClean: saved.deepClean || '', lane: saved.lane === 'payafter' ? 'payafter' : 'prepay' },
        { zip: 'none', picked: 'none', city: Boolean(s.city), resume: true, quote: false });
      return;
    }
    const asked = pkg ? '' : (url.searchParams.get('service') || '');
    // What the lines above and below leave in state, written out once so the shadow machine starts from the same place.
    let restoredSelection: Selection = { service: saved.service || '', packageId: saved.packageId || '', tierId: saved.tierId || '', addOns: [], addPlans: [], lastCleaned: saved.lastCleaned || '', deepClean: saved.deepClean || '', lane: saved.lane === 'payafter' ? 'payafter' : 'prepay' };
    if (pkg) restoredSelection = { ...restoredSelection, service: pkg.service_slug, packageId: pkg.id };
    // An add-on is booked through its plan, with the add-on already chosen at the price step.
    const askedAddOn = props.services.find((s) => s.slug === asked && s.kind === 'addon');
    if (askedAddOn) setWantAddOn(askedAddOn.slug);
    const svcSlug = askedAddOn ? (askedAddOn.related_slugs[0] ?? '') : asked;
    const entry = svcSlug ? bookableServices(catalog).find((x) => x.service.slug === svcSlug) : undefined;
    if (entry) {
      if (entry.shape === 'quote') { shadowStart(restoredSelection, { zip: 'none', picked: 'service', city: false, resume: false, quote: true }); window.location.replace(`/custom-quote?service=${entry.service.slug}`); return; }
      setEntryService(entry.service.slug);
      // Anything saved for a different service belongs to an earlier visit.
      if (saved.service !== entry.service.slug) { setPackageId(''); setTierId(''); }
      setService(entry.service.slug);
      restoredSelection = { ...restoredSelection, service: entry.service.slug, ...(saved.service !== entry.service.slug ? { packageId: '', tierId: '' } : {}) };
    }
    const pickedKind = pkg ? 'package' : entry ? 'service' : 'none';

    // A ZIP that arrived with the visitor is answered immediately from the generated map, and
    // the server re-answers it at the price step anyway.
    if (z && zipMap[z]) {
      const slug = zipMap[z];
      setCity(slug);
      setCityName(areas.find((a) => a.slug === slug)?.name ?? '');
      setHistory(pkg || entry ? ['service'] : []);
      setStep(pkg ? 'price' : entry ? 'size' : 'service');
      trackOnce('zip', { postal_code: z, area_slug: slug });
      shadowStart(restoredSelection, { zip: 'served', picked: pickedKind, city: true, resume: false, quote: false });
    } else if (zipIn(fromUrl)) {
      shadowStart(restoredSelection, { zip: 'pending', picked: pickedKind, city: false, resume: false, quote: false });
      // A ZIP typed into a ZIP box on another page that is NOT on the map. It used to land here
      // on the same question it had just answered, with the answer filled in and nothing said.
      // Ask the server now, so the visitor gets the honest sentence and the waitlist at once.
      void resolveZip(z);
    } else {
      if (saved.city) { setCity(saved.city); setCityName(saved.cityName || ''); }
      if (pkg || entry) { setHistory(['service']); setStep(pkg ? 'price' : 'size'); }
      shadowStart(restoredSelection, { zip: 'none', picked: pickedKind, city: Boolean(saved.city), resume: false, quote: false });
    }
  }, []);

  // `track` closes over state that is not set yet during the first effect, so the first call
  // passes its own values.
  const trackOnce = (stepName: string, extra: Record<string, unknown>) => {
    try {
      fetch('/api/booking/track', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: idem.current, step: stepName, source: sessionSource(), entry: entryPage(), control: cameFrom.current.control, ...extra }),
      }).catch(() => {});
    } catch { /* never load-bearing */ }
  };

  // ---- THE SHADOW MACHINE (src/shared/booking-machine.ts). It hears the same events the page acts on, draws nothing and
  // changes nothing. When what it believes differs from what the page shows, that is recorded once through `track`.
  // Every line here is wrapped: it can neither throw into the booking nor block one.
  const shadow = useRef<Actor<ReturnType<typeof createBookingMachine>> | null>(null);
  const shadowSaid = useRef(new Set<string>());
  const shadowReady = useRef(false);
  const sh = (e: Ev) => { try { shadow.current?.send(e); } catch { /* shadow only */ } };
  const shadowStart = (selection: Selection, open: { zip: 'served' | 'pending' | 'none'; picked: 'package' | 'service' | 'none'; city: boolean; resume: boolean; quote: boolean }) => {
    try {
      shadow.current = createActor(createBookingMachine(catalog, { cleanupPolicy: props.cleanupPolicy, payAfterOffered: props.lanesEnabled.includes('payafter') }));
      shadow.current.start();
      shadow.current.send({ type: 'ENTER', selection, ...open });
    } catch { shadow.current = null; }
  };

  useEffect(() => {
    if (!restored.current) return;
    sessionStorage.setItem(STORE, JSON.stringify({ zip, city, cityName, address, service, packageId, tierId, lastCleaned, deepClean, lane: laneChoice, name, email, phone, gate, notes, addOns, addPlans, startDate, idem: idem.current }));
  }, [zip, city, cityName, address, service, packageId, tierId, lastCleaned, deepClean, laneChoice, name, email, phone, gate, notes, addOns, addPlans, startDate]);

  useEffect(() => { headingRef.current?.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'smooth' }); }, [step]);

  const go = (next: Step) => { setError(''); setHistory((h) => [...h, step]); setStep(next); };
  const back = () => { sh({ type: 'BACK' }); setError(''); setHistory((h) => { const copy = [...h]; const prev = copy.pop(); if (prev) setStep(prev); return copy; }); };

  const area = areas.find((a) => a.slug === city);
  const shapes = useMemo(() => bookableServices(catalog), [catalog]);
  const shapeOf = (slug: string) => shapes.find((s) => s.service.slug === slug)?.shape ?? 'quote';
  const pkgs = useMemo(() => catalog.packages.filter((p) => p.service_slug === service).sort((a, b) => a.sort_order - b.sort_order), [service]);
  const serviceTiers = useMemo(() => catalog.tiers.filter((t) => t.service_slug === service).sort((a, b) => a.sort_order - b.sort_order), [service]);
  // WHAT A BOOKING IS comes from one pure module (src/shared/booking-derive.ts), read by the machine too.
  const policy: Policy = useMemo(() => ({ cleanupPolicy: props.cleanupPolicy, payAfterOffered: props.lanesEnabled.includes('payafter') }), [props.cleanupPolicy, props.lanesEnabled]);
  const selection: Selection = { service, packageId, tierId, addOns, addPlans, lastCleaned, deepClean, lane: laneChoice };
  const b = bookingOf(catalog, selection, policy);
  const { pkg, oneTime, quote, isOneTime, extraTierIds, withPackageIds, lane, catchUp } = b;
  const deepTiers = useMemo(() => catalog.tiers.filter((t) => t.service_slug === DEEP_CLEAN && !t.requires_quote && t.price_cents), []);
  /**
   * WHAT MAY BE ADDED, from the service graph: the same rows the server checks a booking against. A
   * tier list when it is a one-time job, a plan list when it is weekly. `add_on` happens on this
   * visit; `follow_on` keeps the result going. Quote-only sizes are left out: this is a price list.
   */
  const graph = useMemo(() => graphOf(catalog), []);
  const nameOf = (slug: string) => props.services.find((x) => x.slug === slug)?.name ?? slug;
  const offerRows = (kind: 'add_on' | 'follow_on') => offerRowsOf(catalog, graph, service, kind, (t) => tierPrice(t).kind === 'price');
  // The services of the chosen moment come first, then the rest in the order they were approved.
  const addOnRows = useMemo(() => offerRows('add_on').filter((r) => !repeatsChosen(catalog, graph, addOns, r.other_slug)).sort((a, b) => Number(wantSet.includes(b.other_slug)) - Number(wantSet.includes(a.other_slug))), [service, wantSet, addOns]);
  const followRows = useMemo(() => offerRows('follow_on'), [service]);
  const addOnServices = useMemo(() => props.services.filter((s) => s.kind === 'addon'), [props.services]);
  const toggleTier = (rowTiers: Tier[], id: string) => { sh({ type: 'TOGGLE_ADDON', id, rowIds: rowTiers.map((t) => t.id) }); setAddOns((a) => toggledTier(a, rowTiers.map((t) => t.id), id)); };
  const togglePlan = (rowPlans: { id: string }[], id: string) => { sh({ type: 'TOGGLE_PLAN', id, rowIds: rowPlans.map((p) => p.id) }); setAddPlans((a) => toggledPlan(a, rowPlans.map((p) => p.id), id)); };

  const serviceInfo = props.services.find((s) => s.slug === service);

  // The lane and the catch-up tier are settled by one function the machine applies too.
  const settled = settle(catalog, selection, policy);
  useEffect(() => { if (settled.lane !== laneChoice) setLane(settled.lane); }, [settled.lane, laneChoice]);

  // Does the shadow machine hold the same step and the same booking as the page? Said once per kind, never thrown.
  const pageSignature = signature(catalog, policy, settled);
  useEffect(() => {
    try {
      const a = shadow.current;
      if (!a || !shadowReady.current) return;   // the first commit still shows the pre-restore page
      const snap = a.getSnapshot();
      const ms = stepOf(snap.value);
      if (ms === 'left') return;   // the browser is leaving; the page still shows the old step
      const said: string[] = [];
      if (ms !== step) said.push(`step page=${step} machine=${ms}`);
      if (signature(catalog, policy, snap.context.sel) !== pageSignature) said.push('selection differs');
      for (const d of said) {
        if (shadowSaid.current.has(d)) continue;
        shadowSaid.current.add(d);
        track('shadow.disagree', { detail: d });
      }
    } catch { /* shadow only */ }
  }, [step, pageSignature]);
  useEffect(() => { shadowReady.current = true; }, []);

  const firstCharge = b.firstChargeCents;
  /**
   * THE PRICE THE FUNNEL RECORDS IS THE PRICE OF THE THING, not the first charge.
   *
   * Both are on screen - $120 a month, $60 for the first month half off - and only one of them
   * means anything a month later. The admin's hour block prints this number followed by "/mo",
   * and the growth board compares it across sessions; recording the promotional figure would
   * make every plan look like a different product. The discount is a discount ON this.
   */
  const priceSeen = b.priceSeenCents;
  /** What the last-cleaned answer adds to the first visit, in cents, or null when it adds nothing. */
  const surchargeCents = catchUp.kind === 'charge' ? catchUp.cents : null;

  /**
   * THE RENEWAL TERMS, from the same function the server writes into `consents.text_shown`.
   *
   * Null for a one-time job on purpose: §17601 defines the article around things that renew or
   * continue, and a single cleanup does neither, so there is nothing to consent to and a
   * renewal sentence over it would be a false statement (R9 §0). The review step reads the null
   * and shows no checkbox.
   */
  const terms = useMemo(() => {
    if (isOneTime || !quote || !quote.ok) return null;
    if (lane === 'payafter' && !firstChargeOn) return null;   // the date is not optional
    return renewalTerms({
      lane,
      monthlyCents: quote.monthlyCents,
      firstChargeCents: quote.firstChargeCents,
      firstChargeOn: lane === 'payafter' ? firstChargeOn : null,
      packageName: planNames(quote),
      priceMayChange: quote.flags.containsFromPrice,
      cancelEmail: props.businessEmail,
      businessName: props.businessName,
    });
  }, [isOneTime, quote?.ok && quote.package.id, quote?.ok && quote.firstChargeCents, quote?.ok && quote.monthlyCents, quote?.ok && planNames(quote), lane, firstChargeOn]);

  /**
   * THE CATCH-UP, derived from the answer rather than chosen from a menu.
   *
   * Under `required_beyond_two_weeks` the customer no longer picks which catch-up tier applies
   * and no longer has a "No thanks, just weekly" button: the answer to "when was the yard last
   * cleaned" selects Josue's own tier for that band, and it is added to the first charge.
   */
  const catchUpRequired = catchUpIsRequired(policy);
  const lastCleanedAsked = asksLastCleaned(catalog, service);

  // Keep the extra the server will price in step with what the screen shows. Under the required
  // policy the tier is not the customer's to choose, so it is set here rather than by a click.
  useEffect(() => {
    if (catchUpRequired && settled.deepClean !== deepClean) setDeepClean(settled.deepClean);
  }, [catchUpRequired, settled.deepClean, deepClean]);

  // A change to what is being agreed to un-agrees it. Switching lane after ticking the box would
  // otherwise carry a tick for the prepay sentence onto the pay-after one.
  useEffect(() => { setAgreed(false); }, [terms?.sentence]);

  const niceDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });

  async function resolveZip(value: string) {
    const z = zipIn(value);
    if (!z) { setError('Please enter your 5-digit ZIP code.'); return; }
    setBusy(true); setError(''); setUnserved('');
    try {
      const r = await fetch('/api/booking/zip', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ postal_code: z }) });
      const j = await r.json();
      setZip(z);
      if (j.served) {
        setCity(j.area_slug); setCityName(j.area_name);
        trackOnce('zip', { postal_code: z, area_slug: j.area_slug, city_name: j.area_name });
        sh({ type: 'ZIP_RESULT', served: true, advance: Boolean(pkg || tierId) });
        if (pkg || tierId) go('day');
        return;
      }
      // Known and not served, or never heard of. Both end somewhere, neither pretends.
      setCity(''); setCityName(j.city_name ?? '');
      trackOnce('zip', { postal_code: z, city_name: j.city_name ?? null });
      setUnserved(j.known
        ? `We're not on a route in ${z} yet${j.city_name ? ` (${j.city_name})` : ''}.`
        : `We don't have ${z} on the map yet.`);
      sh({ type: 'ZIP_RESULT', served: false, advance: false });
      go('waitlist');
    } catch {
      setError('We could not check that just now. Please try again.');
    } finally { setBusy(false); }
  }

  async function loadDates() {
    if ((!pkg && !tierId) || !city) return;
    setDates(null);
    setDatesFailed(false);
    try {
      const r = await fetch('/api/booking/price', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ city, postal_code: zip, package_id: pkg?.id ?? '', tier_id: pkg ? '' : tierId, extra_tier_ids: extraTierIds, with_package_ids: withPackageIds }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Could not load days');
      setDates(j.dates);
      sh({ type: 'DATES', count: Array.isArray(j.dates) ? j.dates.length : 0 });
      if (firstCharge != null && j.first_charge_cents !== firstCharge) {
        // The server re-prices from its own rows; the page must never win that argument.
        console.warn('price mismatch between page and server', j.first_charge_cents, firstCharge);
      }
    } catch (e) {
      setError((e as Error).message);
      setDatesFailed(true);
      setDates([]);
      sh({ type: 'DATES', count: 0 });
    }
  }
  useEffect(() => { if (step === 'day') loadDates(); }, [step]);

  // A step is reached when it is on the screen. Firing this from the Continue button would count
  // only the people who carried on, and then "saw a price -> booked" could never be less than
  // 100% - a funnel that cannot show a drop-off is not measuring one.
  useEffect(() => {
    if (step !== 'price' || priceSeen == null) return;
    track('price', {
      price_cents_seen: priceSeen, package_id: pkg?.id ?? null, service_slug: service,
      lane: isOneTime ? 'onetime' : null,
      last_cleaned: lastCleaned || null, surcharge_cents: surchargeCents,
    });
  }, [step, priceSeen, lastCleaned, surchargeCents]);

  // DAY, DETAILS AND REVIEW ARE STEPS TOO (2026-12-11). Before this the row kept the last write,
  // so a session that went price -> zip -> day read as `zip`, and a session that reached review
  // was indistinguishable from one that stopped at details. The server now keeps the furthest
  // step by rank; these three effects are what give it a day, a details and a review to keep.
  useEffect(() => {
    if (step !== 'day') return;
    track('day', { price_cents_seen: priceSeen, package_id: pkg?.id ?? null, service_slug: service, lane: isOneTime ? 'onetime' : null });
  }, [step]);

  useEffect(() => {
    if (step !== 'review') return;
    track('review', {
      price_cents_seen: priceSeen, package_id: pkg?.id ?? null, service_slug: service,
      lane: isOneTime ? 'onetime' : lane, name: name || null, email: email || null, phone: phone || null,
      sms_consent: smsConsent, last_cleaned: lastCleaned || null, surcharge_cents: surchargeCents,
    });
  }, [step]);

  /**
   * THE CONTACT TYPED ON DETAILS, SAVED BEFORE THEY BOOK. 34 of 37 priced sessions left no email
   * or phone at all, so an abandoned booking could not get one follow-up. The effect fires as
   * the details screen is reached and again at most once per 800ms while it is being typed;
   * `track()` upserts the same row, and the `booking.details_seen` event is written once. The
   * visible sentence under the fields says what they are used for, and SMS stays behind the
   * separate consent tick.
   */
  const detailsTrackedAt = useRef(0);
  useEffect(() => {
    if (step !== 'details') return;
    // 2.5s, not 0.8s: the track endpoint's budget is 120 calls/hour per IP, and a fast typist
    // at 0.8s would spend most of it on one session. The submit handler still writes the final
    // values immediately, so an abandoned form keeps whatever was typed before the last pause.
    const wait = Math.max(0, 2500 - (Date.now() - detailsTrackedAt.current));
    const t = setTimeout(() => {
      detailsTrackedAt.current = Date.now();
      track('details', {
        name: name || null, email: email || null, phone: phone || null, sms_consent: smsConsent,
        last_cleaned: lastCleaned || null, surcharge_cents: surchargeCents,
      });
    }, wait);
    return () => clearTimeout(t);
  }, [step, name, email, phone, smsConsent]);

  // Lane B's first charge is the day after the first visit, and the customer is shown the DATE.
  // The offset is the setting the server uses, never a literal.
  useEffect(() => {
    if (!startDate) return setFirstChargeOn('');
    const offset = Math.max(1, Math.round(props.payafterOffsetDays));
    setFirstChargeOn(new Date(Date.parse(`${startDate}T12:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10));
  }, [startDate, props.payafterOffsetDays]);

  async function checkout() {
    if (!pkg && !tierId) return;
    // Belt as well as braces: the button is disabled without the tick, and the server refuses
    // the request without the sentence. Neither alone is the record §17602(a)(6) asks for.
    if (terms && !agreed) return;
    setBusy(true); setError('');
    try {
      const r = await fetch('/api/booking/checkout', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          address: address || `ZIP ${zip}`, city, postal_code: zip,
          package_id: pkg?.id ?? '', tier_id: pkg ? '' : tierId,
          extra_tier_ids: extraTierIds, with_package_ids: withPackageIds, last_cleaned: b.lastCleaned,
          lane, session_id: idem.current,
          start_date: startDate, name, email, phone, gate_code: gate, access_notes: notes,
          // WHERE THIS PAYMENT CAME FROM (2026-12-11). `source` is the referrer host or the
          // reserved `gbp-book`; `entry` is the page the session landed on; `ga_client_id` joins
          // the payment to its GA4 session. All three go into Checkout metadata server-side.
          source: sessionSource(),
          entry: entryPage(),
          ga_client_id: gaClientId(),
          ga_session_id: gaSessionId(),
          // The key names the selection too: a customer who backs out of Stripe, changes what they
          // want and pays again must get a new checkout, not the old session at the old price.
          idempotency_key: `${idem.current}:${[pkg?.id, tierId, ...extraTierIds, ...withPackageIds, lane, startDate, name, email, phone, address, zip, gate, notes, lastCleaned].join('|').replace(/-/g, '').split('').reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7).toString(36)}`,
          // The sentence the customer actually read. The server re-renders it from its own rows
          // and refuses the booking if the two differ, so this is a witness and not an input —
          // a browser cannot talk itself into a cheaper set of terms by sending nicer words.
          consent_text: terms ? terms.sentence : null,
        }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Something went wrong. Please try again.');
      gaLead(j.mode === 'checkout' ? 'booking' : 'booking_request');
      if (j.mode === 'checkout' && j.url) { sh({ type: 'CHECKED_OUT', mode: 'checkout' }); window.location.href = j.url; return; }
      if (j.mode === 'request') { sh({ type: 'CHECKED_OUT', mode: 'request' }); setRequestInfo({ start: j.start_label }); sessionStorage.removeItem(STORE); go('request'); }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function joinWaitlist() {
    setBusy(true); setError('');
    try {
      const r = await fetch('/api/booking/waitlist', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: address || `ZIP ${zip}`, city: cityName || `ZIP ${zip}`, email, phone, name }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Please try again.');
      gaLead('waitlist');
      sh({ type: 'JOINED' });
      go('waitlisted');
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  const stepIndex = ['service', 'size', 'price', 'zip', 'day', 'details', 'review'].indexOf(step);

  // ------------------------------------------------------------------ render helpers ----
  const Heading = ({ children, sub }: { children: React.ReactNode; sub?: React.ReactNode }) => (
    <div className="mb-8">
      <h1 ref={headingRef} tabIndex={-1} className="text-h2 text-forest-900 outline-none">{children}</h1>
      {sub && <p className="mt-3 text-lg text-ink-500">{sub}</p>}
    </div>
  );
  const Choice = ({ selected, onClick, children, badge }: { selected?: boolean; onClick: () => void; children: React.ReactNode; badge?: string }) => (
    <button type="button" onClick={onClick} aria-pressed={selected}
      className={`relative w-full rounded-lg border bg-paper p-5 text-left transition duration-fast ease-brand hover:border-forest-400 hover:shadow-sm focus-visible:shadow-focus ${selected ? 'border-forest-600 ring-2 ring-forest-600' : 'border-line-strong'}`}>
      {badge && <span className="absolute -top-2.5 right-4 rounded-sm bg-amber-500 px-2 py-0.5 text-micro font-semibold uppercase text-forest-900">{badge}</span>}
      {children}
    </button>
  );
  const Primary = ({ disabled, onClick, children, type = 'button' }: { disabled?: boolean; onClick?: () => void; children: React.ReactNode; type?: 'button' | 'submit' }) => (
    <button type={type} disabled={disabled || busy} onClick={onClick} className="btn-primary btn-lg w-full sm:w-auto">
      {busy ? 'One moment…' : children}
    </button>
  );
  /** Every pay button carries it, within a line, always (P16 §5). */
  const CancelAnytime = () => <p className="text-sm text-ink-500">Cancel anytime · No contract · Skip or pause any week</p>;

  return (
    <div className="grid gap-10 lg:grid-cols-12 lg:gap-12">
      <div className="lg:col-span-7">
        {stepIndex < 0 && step === 'waitlist' && history.length > 0 && (
          <button type="button" onClick={back} className="mb-6 inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-base font-medium text-forest-800">Back</button>
        )}
        {stepIndex >= 0 && (
          <div className="mb-8 flex items-center gap-4">
            {history.length > 0 && (
              <button type="button" onClick={back} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-base font-medium text-forest-700 hover:bg-forest-50">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>Back
              </button>
            )}
            <div className="flex flex-1 gap-1.5" aria-label={`Step ${stepIndex + 1} of 7`} role="progressbar" aria-valuemin={1} aria-valuemax={7} aria-valuenow={stepIndex + 1}>
              {Array.from({ length: 7 }).map((_, i) => <span key={i} className={`h-1.5 flex-1 rounded-full transition-colors duration-base ${i <= stepIndex ? 'bg-forest-600' : 'bg-line'}`} />)}
            </div>
          </div>
        )}

        {error && <div role="alert" className="mb-6 rounded-md border border-danger/30 bg-danger-100 px-4 py-3 text-base text-danger">{error}</div>}

        <div key={step} className="animate-fade-up">
          {step === 'zip' && (
            <form onSubmit={(e) => { e.preventDefault(); resolveZip(zip); }}>
              {entryService && (
                <p className="mb-3 inline-flex items-center gap-2 rounded-full bg-forest-100 px-4 py-1.5 text-sm font-semibold text-forest-800" data-entry-service={entryService}>
                  {props.services.find((x) => x.slug === entryService)?.name ?? 'Your service'}
                </p>
              )}
              <Heading sub="So we can show you the days we're there.">Where's your yard?</Heading>
              <label htmlFor="bk-zip" className="field-label">ZIP code</label>
              <input id="bk-zip" ref={zipRef} className="field max-w-[220px] text-lg" inputMode="numeric" autoComplete="postal-code"
                placeholder="93030" value={zip} onChange={(e) => setZip(e.target.value)} required />
              <p className="mt-2 text-sm text-ink-500">Pasted your whole address? That works too.</p>
              <div className="mt-8"><Primary type="submit">See my days</Primary></div>
            </form>
          )}

          {step === 'service' && (
            <div>
              <Heading sub={area ? <>Great news — we serve <strong className="font-semibold text-forest-900">{area.name}</strong>.</> : undefined}>What do you need?</Heading>
              <div className="grid gap-3">
                {shapes.map(({ service: s, shape, fromCents }) => {
                  const info = props.services.find((x) => x.slug === s.slug);
                  return (
                    <Choice key={s.slug} selected={service === s.slug} badge={s.slug === 'weekly-pooper-scooper-service' ? 'Most popular' : undefined}
                      onClick={() => {
                        setService(s.slug); setPackageId(''); setTierId(''); setAddPlans([]); setAddOns([]); setWantAddOn(''); setWantSet([]); setLastCleaned(''); setDeepClean('');
                        sh({ type: 'PICK_SERVICE', slug: s.slug, quote: shape === 'quote' });
                        if (shape === 'quote') { window.location.href = `/custom-quote?service=${s.slug}`; return; }
                        go('size');
                      }}>
                      <span className="flex items-start justify-between gap-4">
                        <span>
                          <span className="block text-lg font-semibold text-forest-900">{info?.name ?? s.name}</span>
                          <span className="mt-1 block text-base text-ink-500">
                            {HINT[s.slug] ?? (shape === 'recurring' ? 'Every week, same day' : shape === 'one_time' ? 'A one-time visit' : 'Call or send the details for one price')}
                          </span>
                        </span>
                        {fromCents != null && (
                          <span className="shrink-0 text-right text-sm text-ink-500">from
                            <span className="block text-lg font-semibold text-forest-900">{formatCents(fromCents)}{shape === 'recurring' ? '/week' : ''}</span>
                          </span>
                        )}
                      </span>
                    </Choice>
                  );
                })}
                {(catalog.bundles ?? []).map((b) => (
                  <Choice key={b.slug} data-bundle={b.slug}
                    onClick={() => { sh({ type: 'PICK_SERVICE', slug: b.base_slug, quote: false }); setService(b.base_slug); setPackageId(''); setTierId(''); setAddPlans([]); setAddOns([]); setWantAddOn(''); setWantSet(b.members); setLastCleaned(''); setDeepClean(''); go('size'); }}>
                    <span className="block text-lg font-semibold text-forest-900">{b.name}</span>
                    <span className="mt-1 block text-base text-ink-500">{b.customer_line}</span>
                  </Choice>
                ))}
                {addOnServices.filter((a) => a.slug === 'yard-sanitizing').map((a) => {
                  const low = catalog.tiers.filter((t) => t.service_slug === a.slug && t.price_cents).sort((x, y) => (x.price_cents ?? 0) - (y.price_cents ?? 0))[0];
                  return (
                    <Choice key={a.slug} selected={wantAddOn === a.slug}
                      onClick={() => { setService(a.related_slugs[0]); setPackageId(''); setTierId(''); setAddPlans([]); setAddOns([]); setWantAddOn(a.slug); setLastCleaned(''); setDeepClean(''); sh({ type: 'PICK_SERVICE', slug: a.related_slugs[0], quote: false }); go('size'); }}>
                      <span className="flex items-start justify-between gap-4">
                        <span>
                          <span className="block text-lg font-semibold text-forest-900">{a.name}</span>
                          <span className="mt-1 block text-base text-ink-500">A one-time treatment added to weekly scooping</span>
                        </span>
                        {low && <span className="shrink-0 text-right text-sm text-ink-500">from<span className="block text-lg font-semibold text-forest-900">{formatCents(low.price_cents ?? 0)}</span></span>}
                      </span>
                    </Choice>
                  );
                })}
              </div>
            </div>
          )}

          {step === 'size' && (
            <div>
              <Heading sub={wantAddOn === 'yard-sanitizing' ? 'Weekly scooping first, then pick your yard size for the sanitizing.' : /yard\?$/.test(SIZE_QUESTION[service] ?? '') ? 'Not sure? Pick the closest and Josue will confirm.' : undefined}>{SIZE_QUESTION[service] ?? 'Which fits best?'}</Heading>
              <div className="grid grid-cols-2 gap-3">
                {shapeOf(service) === 'recurring' && pkgs.map((p) => (
                  <Choice key={p.id} selected={packageId === p.id} badge={p.featured ? 'Most booked' : undefined}
                    onClick={() => { setPackageId(p.id); setTierId(''); sh({ type: 'PICK_PACKAGE', id: p.id }); go('price'); }}>
                    <span className="block text-lg font-semibold text-forest-900">{p.short_label}</span>
                    <span className="mt-1 block text-base text-ink-500">{formatCents(weeklyCents(p))}/week · {formatCents(p.monthly_price_cents)}/month</span>
                  </Choice>
                ))}
                {shapeOf(service) === 'one_time' && serviceTiers.map((t) => {
                  const p = tierPrice(t);
                  const quoteOnly = p.kind !== 'price';
                  return (
                    <Choice key={t.id} selected={tierId === t.id}
                      onClick={() => {
                        if (quoteOnly) { sh({ type: 'QUOTE_EXIT' }); window.location.href = `/custom-quote?service=${service}&size=${encodeURIComponent(t.label)}${zip ? `&zip=${zip}` : ''}`; return; }
                        setTierId(t.id); setPackageId(''); sh({ type: 'PICK_TIER', id: t.id }); go('price');
                      }}>
                      <span className="block text-lg font-semibold text-forest-900">{t.label}</span>
                      <span className="mt-1 block text-base text-ink-500">{quoteOnly ? 'Get a quote' : formatCents(p.cents)}</span>
                    </Choice>
                  );
                })}
                {ONE_VISIT_TOO.has(service) && pkgs.map((p) => {
                  const t = catalog.tiers.find((x) => x.id === p.tier_id);
                  return t && tierPrice(t).kind === 'price' ? (
                    <Choice key={`once-${t.id}`} selected={tierId === t.id}
                      onClick={() => { setTierId(t.id); setPackageId(''); sh({ type: 'PICK_TIER', id: t.id }); go('price'); }}>
                      <span className="block text-lg font-semibold text-forest-900">Just one visit</span>
                      <span className="mt-1 block text-base text-ink-500">{formatCents(t.price_cents ?? 0)}</span>
                    </Choice>
                  ) : null;
                })}
                {shapeOf(service) === 'recurring' && catalog.tiers.filter((t) => t.service_slug === service && t.requires_quote).map((t) => (
                  <Choice key={t.id} onClick={() => { sh({ type: 'QUOTE_EXIT' }); window.location.href = `/custom-quote?service=${service}&size=${encodeURIComponent(t.label)}${zip ? `&zip=${zip}` : ''}`; }}>
                    <span className="block text-lg font-semibold text-forest-900">{t.label}</span>
                    <span className="mt-1 block text-base text-ink-500">Bigger job: we'll quote it</span>
                  </Choice>
                ))}
              </div>
            </div>
          )}

          {step === 'price' && (pkg || (oneTime && oneTime.ok)) && (
            <div>
              <Heading>Here's your price</Heading>

              {pkg && quote && quote.ok && (
                <div className="rounded-xl border border-line bg-paper p-6 shadow-md sm:p-8">
                  <p className="text-base font-semibold text-forest-800">{pkg.name}</p>
                  <p className="mt-2 flex items-baseline gap-2"><span className="font-serif text-h1 text-forest-900">{formatCents(weeklyCents(pkg))}</span><span className="text-lg text-ink-500">/week</span></p>
                  <p className="mt-1 text-base text-ink-500">
                    {formatCents(pkg.monthly_price_cents)} a month, billed monthly · every week · cancel anytime
                  </p>
                  {quote.discountCents > 0 && (
                    <div className="mt-6 flex items-center justify-between rounded-md bg-amber-100 px-4 py-3">
                      <span className="text-base font-semibold text-amber-700">First month half off</span>
                      <span className="text-base text-amber-700"><s className="mr-2 opacity-70">{formatCents(pkg.monthly_price_cents)}</s><strong>{formatCents(pkg.monthly_price_cents - quote.discountCents, { forceDecimals: true })}</strong></span>
                    </div>
                  )}
                  {!tierId && serviceInfo && serviceInfo.what_includes.length > 0 && (
                    <ul className="mt-6 grid gap-2 text-base text-ink-700 sm:grid-cols-2">
                      {serviceInfo.what_includes.slice(0, 6).map((w) => (
                        <li key={w} className="flex gap-2"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="mt-1 shrink-0 text-forest-500" aria-hidden="true"><path d="M5 12l5 5 9-10" /></svg>{w}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {tierId && oneTime && oneTime.ok && (
                <div className="mb-4 rounded-xl border border-line bg-paper p-6 shadow-md sm:p-8">
                  <p className="text-base font-semibold text-forest-800">{oneTime.service.name}</p>
                  <p className="mt-2 font-serif text-h1 text-forest-900">{formatCents(oneTime.jobCents)}</p>
                  <p className="mt-1 text-base text-ink-500">{oneTime.tier.label} · {pkg ? 'done on your first visit' : 'one visit, paid when you book'}</p>
                </div>
              )}

              {/*
                ANYTHING ELSE WHILE HE IS THERE. Only what truly fits this job, from the service graph.
                Inline and optional, never a step of its own; each with its own price, and the running
                total under it (Baymard 2021; Morwitz, Greenleaf & Johnson 1998).
              */}
              {addOnRows.length > 0 && (
                <fieldset className="mt-8" data-add-ons>
                  <legend className="text-lg font-semibold text-forest-900">Add to this visit</legend>
                  <p className="mt-1 text-base text-ink-500">Optional, and no second trip.</p>
                  <div className="mt-3 space-y-3">
                    {addOnRows.map((r) => {
                      const chosenTier = r.tiers.find((t) => addOns.includes(t.id));
                      const chosenPlan = r.plans.find((p) => addPlans.includes(p.id));
                      const chosen = chosenTier ?? chosenPlan;
                      const open = openAddOn === r.other_slug || wantAddOn === r.other_slug || (wantSet.includes(r.other_slug) && !chosen);
                      const from = r.plans.length ? `from ${formatCents(Math.min(...r.plans.map((p) => weeklyCents(p))))}/week` : r.tiers.length > 1 ? `from ${formatCents(Math.min(...r.tiers.map((t) => t.price_cents ?? 0)))}` : `${formatCents(r.tiers[0]?.price_cents ?? 0)}${r.tiers[0]?.price_suffix ?? ''}`;
                      return (
                        <div key={r.other_slug} data-add-on={r.other_slug} className={`rounded-lg border bg-paper ${chosen ? 'border-forest-600' : wantAddOn === r.other_slug || wantSet.includes(r.other_slug) ? 'border-2 border-amber-400' : 'border-line'}`}>
                          <button type="button" aria-expanded={open} className="flex w-full items-center justify-between gap-3 p-4 text-left"
                            onClick={() => {
                              if (r.tiers.length === 1 && !r.plans.length) { toggleTier(r.tiers, r.tiers[0].id); return; }
                              setOpenAddOn(open ? '' : r.other_slug); if (wantAddOn === r.other_slug) setWantAddOn('');
                            }}>
                            <span className="min-w-0">
                              <span className="block text-base font-semibold text-forest-900">{nameOf(r.other_slug)}</span>
                              <span className="block text-sm text-ink-500">{chosen ? ('short_label' in chosen ? chosen.short_label : chosen.label) : r.customer_line}</span>
                            </span>
                            <span className="shrink-0 text-right text-sm font-semibold text-forest-800">
                              {chosen ? `+${chosenTier ? formatCents(chosenTier.price_cents ?? 0) : `${formatCents(weeklyCents(chosenPlan!))}/week`}` : from}
                            </span>
                          </button>
                          {open && !(r.tiers.length === 1 && !r.plans.length) && (
                            <div className="flex flex-wrap gap-2 px-4 pb-4">
                              {r.plans.length > 0
                                ? r.plans.map((p) => {
                                    const on = addPlans.includes(p.id);
                                    return <button key={p.id} type="button" aria-pressed={on} onClick={() => { togglePlan(r.plans, p.id); setOpenAddOn(''); }}
                                      className={`rounded-md border px-3 py-2 text-base font-medium transition duration-fast ${on ? 'border-forest-600 bg-forest-600 text-white' : 'border-line-strong bg-paper text-forest-800 hover:border-forest-400'}`}>{p.short_label} · +{formatCents(weeklyCents(p))}/week</button>;
                                  })
                                : r.tiers.map((t) => {
                                    const on = addOns.includes(t.id);
                                    return <button key={t.id} type="button" aria-pressed={on} onClick={() => { toggleTier(r.tiers, t.id); setOpenAddOn(''); }}
                                      className={`rounded-md border px-3 py-2 text-base font-medium transition duration-fast ${on ? 'border-forest-600 bg-forest-600 text-white' : 'border-line-strong bg-paper text-forest-800 hover:border-forest-400'}`}>{t.label} · +{formatCents(t.price_cents ?? 0)}{t.price_suffix}</button>;
                                  })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </fieldset>
              )}
              {followRows.length > 0 && (
                <fieldset className="mt-8" data-follow-ons>
                  <legend className="text-lg font-semibold text-forest-900">Keep it that way</legend>
                  <p className="mt-1 text-base text-ink-500">Every week after this visit, billed monthly. Cancel anytime.</p>
                  <div className="mt-3 space-y-3">
                    {followRows.map((r) => (
                      <div key={r.other_slug} data-follow-on={r.other_slug} className="rounded-lg border border-line bg-paper p-4">
                        <p className="text-base font-semibold text-forest-900">{nameOf(r.other_slug)}</p>
                        <p className="mt-0.5 text-base text-ink-500">{r.customer_line}</p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          {r.plans.map((p) => {
                            const on = addPlans.includes(p.id);
                            return <button key={p.id} type="button" aria-pressed={on} onClick={() => { sh({ type: 'SET_FOLLOW', id: p.id }); setAddPlans((a) => toggledFollow(a, p.id)); }}
                              className={`rounded-md border px-3 py-2 text-base font-medium transition duration-fast ${on ? 'border-forest-600 bg-forest-600 text-white' : 'border-line-strong bg-paper text-forest-800 hover:border-forest-400'}`}>{p.short_label} · {formatCents(weeklyCents(p))}/week</button>;
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </fieldset>
              )}
              {(addOns.length > 0 || addPlans.length > 0) && firstCharge !== null && (
                <p className="mt-4 rounded-md bg-forest-50 px-4 py-3 text-base text-forest-900" data-running-total>
                  Today <strong className="font-semibold">{formatCents(firstCharge, { forceDecimals: firstCharge % 100 !== 0 })}</strong>
                  {quote && quote.ok ? <>, then <strong className="font-semibold">{formatCents(quote.monthlyCents)}</strong> a month</> : null}
                </p>
              )}

              {/* Add-on attach happens HERE, not after (P14 §A2 lever 3). */}
              {service === CATCH_UP_SERVICE && deepTiers.length > 0 && (
                <fieldset className="mt-8">
                  <legend className="text-lg font-semibold text-forest-900">When was the yard last cleaned?</legend>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {LAST_CLEANED.map((o) => (
                      <button key={o.key} type="button" aria-pressed={lastCleaned === o.key} onClick={() => { sh({ type: 'ANSWER_LAST', key: o.key }); setLastCleaned(o.key); if (o.key === 'this_week' || o.key === 'two_weeks') setDeepClean(''); }}
                        className={`rounded-md border px-4 py-2.5 text-base font-medium transition duration-fast ${lastCleaned === o.key ? 'border-forest-600 bg-forest-600 text-white' : 'border-line-strong bg-paper text-forest-800 hover:border-forest-400'}`}>{o.label}</button>
                    ))}
                  </div>
                  {/*
                    WHY THE PRICE MOVED, in Josue's own terms. A customer who is told the number
                    changed and not told why reads it as a bait and switch; the sentence is the
                    difference between a surcharge and an explanation.
                  */}
                  {catchUpRequired && catchUp.kind === 'charge' && (
                    <div className="mt-4 rounded-lg border border-forest-300 bg-forest-50 p-5" data-catch-up="charge">
                      <p className="text-base text-forest-900">
                        <strong className="font-semibold">Your first visit is {formatCents(catchUp.cents)} more.</strong>{' '}
                        The weekly price is for a yard that gets done every week. Yours has {catchUp.band} on it,
                        so the first visit is a full reset — then the weekly price keeps it that way.
                      </p>
                      <p className="mt-2 text-sm text-ink-600">{catchUp.tier.label} · one time, on your first visit only</p>
                    </div>
                  )}
                  {catchUpRequired && catchUp.kind === 'quote' && (
                    <div className="mt-4 rounded-lg border border-amber-400 bg-amber-50 p-5" data-catch-up="quote">
                      <p className="text-base text-forest-900">
                        <strong className="font-semibold">Josue will price your first visit himself.</strong>{' '}
                        A yard this far behind is a bigger job than a weekly visit, and he would rather look at it than
                        guess. Book below and he will confirm the first-visit price before anything is charged — your
                        weekly price is unaffected.
                      </p>
                    </div>
                  )}

                  {/* The pre-2026-09-19 behaviour, still reachable by setting the policy back
                      to `offer_optional`: the customer picks a tier, or declines. */}
                  {!catchUpRequired && (lastCleaned === 'month' || lastCleaned === 'longer') && (

                    <div className="mt-4 rounded-lg border border-line bg-forest-50 p-5">
                      <p className="text-base text-forest-900"><strong className="font-semibold">Start fresh with a one-time deep clean?</strong> We'll reset the whole yard on your first visit, then keep it that way.</p>
                      <div className="mt-3 grid gap-2 sm:grid-cols-2">
                        {deepTiers.map((t: Tier) => {
                          const p = tierPrice(t);
                          return (
                            <button key={t.id} type="button" aria-pressed={deepClean === t.id} onClick={() => { sh({ type: 'SET_DEEP', id: t.id }); setDeepClean(deepClean === t.id ? '' : t.id); }}
                              className={`rounded-md border p-3 text-left text-base transition duration-fast ${deepClean === t.id ? 'border-forest-600 bg-paper ring-2 ring-forest-600' : 'border-line-strong bg-paper hover:border-forest-400'}`}>
                              <span className="block font-semibold text-forest-900">+ {p.kind === 'quote' ? 'Quote' : formatCents(p.cents)}</span>
                              <span className="block text-sm text-ink-500">{t.label}</span>
                            </button>
                          );
                        })}
                      </div>
                      <button type="button" className="mt-3 text-sm font-medium text-forest-700 underline underline-offset-4" onClick={() => { sh({ type: 'SET_DEEP', id: '' }); setDeepClean(''); }}>No thanks, just weekly</button>
                    </div>
                  )}
                </fieldset>
              )}

              {/* THE TWO LANES (P16 §5). Prepay is the default; pay-after is what keeps faith with
                  the "No credit card required" this site has promised for years. */}
              {b.canPayAfter && quote && quote.ok && (
                <fieldset className="mt-8">
                  <legend className="text-lg font-semibold text-forest-900">How would you like to start?</legend>
                  <div className="mt-3 grid gap-3">
                    <Choice selected={lane === 'prepay'} onClick={() => { sh({ type: 'SET_LANE', lane: 'prepay' }); setLane('prepay'); track('lane', { lane: 'prepay', price_cents_seen: priceSeen }); }}>
                      <span className="flex items-center justify-between gap-4">
                        <span>
                          <span className="block text-lg font-semibold text-forest-900">Start now</span>
                          <span className="mt-1 block text-base text-ink-500">First month {formatCents(quote.firstChargeCents, { forceDecimals: quote.firstChargeCents % 100 !== 0 })}{quote.discountCents > 0 ? ' — half off' : ''}</span>
                        </span>
                      </span>
                    </Choice>
                    <Choice selected={lane === 'payafter'} onClick={() => { sh({ type: 'SET_LANE', lane: 'payafter' }); setLane('payafter'); track('lane', { lane: 'payafter', price_cents_seen: priceSeen }); }}>
                      <span className="block text-lg font-semibold text-forest-900">Pay after my first visit</span>
                      <span className="mt-1 block text-base text-ink-500">
                        Card saved, nothing charged{startDate ? ` until ${niceDate(firstChargeOn)}` : ' until the day after your first visit'}
                      </span>
                    </Choice>
                  </div>
                </fieldset>
              )}

              <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
                <Primary disabled={lastCleanedAsked && !lastCleaned} onClick={() => { sh({ type: 'CONTINUE' }); go(city ? 'day' : 'zip'); }}>
                  {isOneTime ? 'Choose my day' : 'Choose my start day'}
                </Primary>
                <p className="text-sm text-ink-500" role="status">{lastCleanedAsked && !lastCleaned ? 'Tell us when the yard was last cleaned to see your first price.' : 'Nothing is charged yet.'}</p>
              </div>
              <p className="mt-4 text-base text-ink-700">No contract, no cancellation fee. Rather talk first? <a className="link" href={props.phoneHref}>Call or text {props.phone}</a></p>
            </div>
          )}

          {step === 'day' && (
            <div>
              <Heading sub={area ? <>Pick a day we're in {area.name}.{isOneTime ? '' : ' It becomes your day every week.'}</> : undefined}>
                {isOneTime ? 'When should we come?' : 'When should we start?'}
              </Heading>
              {!dates && <div className="grid gap-3 sm:grid-cols-2">{Array.from({ length: 4 }).map((_, i) => <div key={i} className="h-20 animate-pulse rounded-lg bg-line/60" />)}</div>}
              {datesFailed && (
                <div className="rounded-lg border border-line bg-paper p-6">
                  <p className="text-lg text-forest-900">We could not load the days just now.</p>
                  <button type="button" className="btn-secondary mt-4" onClick={loadDates}>Try again</button>
                </div>
              )}
              {dates && dates.length === 0 && !datesFailed && (
                <div className="rounded-lg border border-line bg-paper p-6">
                  <p className="text-lg text-forest-900">Our routes there are full for the next two weeks.</p>
                  <p className="mt-2 text-base text-ink-700">Join the waitlist and we'll let you know the moment a day opens.</p>
                  <button type="button" className="btn-secondary mt-4" onClick={() => { sh({ type: 'GO_WAITLIST' }); go('waitlist'); }}>Join the waitlist</button>
                </div>
              )}
              {dates && dates.length > 0 && (
                <div className="grid gap-3 sm:grid-cols-2">
                  {dates.map((d) => (
                    <Choice key={d.date} selected={startDate === d.date} onClick={() => {
                      if (d.full) return;
                      setStartDate(d.date);
                      sh({ type: 'PICK_DAY' });
                      if (isOneTime) track('onetime', { price_cents_seen: priceSeen, service_slug: service, lane: 'onetime' });
                      go('details');
                    }}>
                      <span className={`block text-lg font-semibold ${d.full ? 'text-ink-400' : 'text-forest-900'}`}>{d.label}</span>
                      <span className="mt-1 block text-sm text-ink-500">{d.full ? 'Full' : isOneTime ? 'One visit' : `Then every ${d.label.split(' ')[0]}`}</span>
                    </Choice>
                  ))}
                </div>
              )}
            </div>
          )}

          {step === 'details' && (
            <form onSubmit={(e) => {
              e.preventDefault();
              // The final values, written before the review screen so an abandoned review still
              // has a contact. Same row, same event; `track()` dedupes the event and upserts.
              track('details', { name: name || null, email: email || null, phone: phone || null, sms_consent: smsConsent, last_cleaned: lastCleaned || null, surcharge_cents: surchargeCents });
              sh({ type: 'SUBMIT' });
              go('review');
            }}>
              <Heading sub="So we can confirm your booking and send your first-visit reminder.">Almost done</Heading>
              <div className="grid gap-5">
                <div><label htmlFor="bk-name" className="field-label">Your name</label><input id="bk-name" className="field" autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} /></div>
                <div><label htmlFor="bk-address" className="field-label">Street address</label>
                  <input id="bk-address" className="field" autoComplete="street-address" required placeholder="123 Main St" value={address} onChange={(e) => setAddress(e.target.value)} />
                  <span className="mt-1 block text-sm text-ink-500">{cityName || area?.name}{zip ? ` ${zip}` : ''}</span></div>
                <div className="grid gap-5 sm:grid-cols-2">
                  <div><label htmlFor="bk-email" className="field-label">Email</label><input id="bk-email" type="email" className="field" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></div>
                  <div><label htmlFor="bk-phone" className="field-label">Mobile phone</label><input id="bk-phone" type="tel" className="field" autoComplete="tel" required minLength={10} value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
                </div>
                {/*
                  WHAT THE CONTACT IS FOR, before it is typed. The email confirms the booking and,
                  if the booking is abandoned after a price, is used for one follow-up. The phone
                  is used for the booking; SMS marketing needs the separate tick below.
                */}
                <p className="text-sm text-ink-500" data-contact-use>
                  We use your email and phone only to confirm this booking and send your first-visit
                  reminder. If you leave before paying, we may email you once. We never sell them.
                </p>
                <label className="flex cursor-pointer items-start gap-3 text-base text-ink-700" data-sms-consent>
                  <input type="checkbox" checked={smsConsent} onChange={(e) => setSmsConsent(e.target.checked)}
                    className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer rounded-sm border-line-strong text-forest-600 focus-visible:shadow-focus" />
                  <span>Text me at this number about this booking. Optional — we will not text you otherwise.</span>
                </label>
                <details className="rounded-lg border border-line bg-paper p-4" data-optional-details>
                  <summary className="cursor-pointer text-base font-medium text-forest-800">Add a gate code or a note (optional)</summary>
                  <div className="mt-4 space-y-5">
                <div><label htmlFor="bk-gate" className="field-label">Gate code <span className="font-normal text-ink-400">(optional)</span></label><input id="bk-gate" className="field" autoComplete="off" value={gate} onChange={(e) => setGate(e.target.value)} /></div>
                <div><label htmlFor="bk-notes" className="field-label">Anything we should know? <span className="font-normal text-ink-400">(optional)</span></label><textarea id="bk-notes" className="field min-h-[96px]" placeholder="Dogs' names, which gate to use, tricky spots…" value={notes} onChange={(e) => setNotes(e.target.value)} /></div>
                  </div>
                </details>
              </div>
              <div className="mt-8"><Primary type="submit">Review and book</Primary></div>
            </form>
          )}

          {step === 'review' && firstCharge != null && (
            <div>
              <Heading>Review your booking</Heading>
              <dl className="divide-y divide-line rounded-lg border border-line bg-paper">
                {[
                  [isOneTime ? 'Job' : 'Plan', isOneTime ? (oneTime && oneTime.ok ? oneTime.label : '') : pkg?.name ?? ''],
                  ['Address', `${address}${cityName ? `, ${cityName}` : ''} ${zip}`.trim()],
                  [isOneTime ? 'Visit' : 'First visit', dates?.find((d) => d.date === startDate)?.label ?? startDate],
                  ['Contact', `${name} · ${email} · ${phone}`],
                ].map(([k, v]) => (
                  <div key={k} className="flex flex-col gap-1 px-5 py-4 sm:flex-row sm:justify-between"><dt className="text-base text-ink-500">{k}</dt><dd className="text-base font-medium text-forest-900 sm:text-right">{v}</dd></div>
                ))}
              </dl>

              <div className="mt-6 rounded-lg bg-forest-50 p-5">
                {!isOneTime && quote && quote.ok && quote.lines.map((l) => (
                  <p key={l.ref + l.kind} className="flex justify-between py-1 text-base text-ink-700"><span>{l.kind === 'package' ? `${l.label} (first month)` : l.label}</span><span>{l.cents < 0 ? '−' : ''}{formatCents(Math.abs(l.cents), { forceDecimals: Math.abs(l.cents) % 100 !== 0 })}</span></p>
                ))}
                {isOneTime && oneTime && oneTime.ok && (
                  <>
                    <p className="flex justify-between py-1 text-base text-ink-700"><span>{oneTime.label}</span><span>{formatCents(oneTime.jobCents)}</span></p>
                    {oneTime.extras.map((e) => <p key={e.tier.id} className="flex justify-between py-1 text-base text-ink-700"><span>{e.label}</span><span>{formatCents(e.cents)}</span></p>)}
                  </>
                )}
                {/* LANE B SAYS THE DATE. Never "later", never "after your first visit" alone. */}
                {!isOneTime && lane === 'payafter' ? (
                  <>
                    <p className="mt-2 flex justify-between border-t border-forest-200 pt-3 text-lg font-semibold text-forest-900"><span>Due today</span><span>Nothing</span></p>
                    <p className="mt-1 text-base text-forest-800">
                      Your card is saved. Your first payment is <strong className="font-semibold">{firstChargeOn ? niceDate(firstChargeOn) : 'the day after your first visit'}</strong>
                      {quote && quote.ok ? ` — ${formatCents(quote.firstChargeCents, { forceDecimals: quote.firstChargeCents % 100 !== 0 })}` : ''}.
                    </p>
                    <p className="mt-1 text-sm text-ink-500">Then {quote && quote.ok ? formatCents(quote.monthlyCents) : ''} a month. Skip, pause or cancel anytime from your account.</p>
                  </>
                ) : (
                  <>
                    <p className="mt-2 flex justify-between border-t border-forest-200 pt-3 text-lg font-semibold text-forest-900"><span>Due today</span><span>{formatCents(firstCharge, { forceDecimals: firstCharge % 100 !== 0 })}</span></p>
                    {!isOneTime && quote && quote.ok && <p className="mt-1 text-sm text-ink-500">Then {formatCents(quote.monthlyCents)} a month. Skip, pause or cancel anytime from your account.</p>}
                  </>
                )}
              </div>

              {/*
                §17602(a)(1) and (a)(4). The renewal terms, clear and conspicuous, in visual
                proximity to the request for consent — then the consent, on its own line, before
                the button. The order is the requirement: terms, then agreement, then pay.

                "Clear and conspicuous" is defined in §17601 as larger or contrasting type set
                off from the surrounding text. So this is text-base inside a bordered card, not
                the text-sm grey line that used to carry "Then $120 a month" underneath the total.
              */}
              {terms && (
                <div className="mt-6 rounded-lg border-2 border-forest-300 bg-paper p-5" data-consent-block>
                  <p className="text-base font-semibold text-forest-900">Before you book — your plan renews</p>
                  <ul className="mt-3 space-y-2">
                    {terms.disclosures.map((d) => (
                      <li key={d.cite} data-consent-cite={d.cite} className="flex gap-2.5 text-base text-ink-700">
                        <span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-forest-500" />
                        <span>{d.text}</span>
                      </li>
                    ))}
                  </ul>
                  <label className="mt-5 flex cursor-pointer items-start gap-3 border-t border-line pt-4">
                    <input
                      type="checkbox"
                      required
                      checked={agreed}
                      onChange={(e) => {
                        setAgreed(e.target.checked);
                        sh({ type: 'AGREE', on: e.target.checked });
                        if (e.target.checked) track('consent.recorded', { lane, price_cents_seen: priceSeen });
                      }}
                      className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer rounded-sm border-line-strong text-forest-600 focus-visible:shadow-focus"
                      aria-describedby="consent-sentence"
                    />
                    <span id="consent-sentence" data-consent-sentence className="text-base text-forest-900">
                      {terms.sentence}
                    </span>
                  </label>
                </div>
              )}

              <div className="mt-8 flex flex-col gap-3">
                <Primary disabled={Boolean(terms) && !agreed} onClick={checkout}>
                  {catchUpRequired && catchUp.kind === 'quote' ? 'Send my booking request' : !isOneTime && lane === 'payafter'
                    ? 'Save my card and book'
                    : `Pay ${formatCents(firstCharge, { forceDecimals: firstCharge % 100 !== 0 })} and book`}
                </Primary>
                {terms && !agreed && (
                  <p className="text-sm text-ink-500" role="status">Tick the box above to continue.</p>
                )}
                <CancelAnytime />
                <p className="flex items-center gap-2 text-sm text-ink-500">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
                  Secure checkout by Stripe. Apple Pay and Google Pay accepted.
                </p>
              </div>
            </div>
          )}

          {step === 'waitlist' && (
            <form onSubmit={(e) => { e.preventDefault(); joinWaitlist(); }}>
              <Heading sub="We're adding routes as we grow. Leave your details and we'll tell you the week we reach you.">
                {unserved || "We're not on your street yet"}
              </Heading>
              <div className="grid gap-5">
                <div><label htmlFor="wl-address" className="field-label">Address</label><input id="wl-address" className="field" autoComplete="street-address" value={address} onChange={(e) => setAddress(e.target.value)} /></div>
                <div><label htmlFor="wl-email" className="field-label">Email</label><input id="wl-email" type="email" className="field" required value={email} onChange={(e) => setEmail(e.target.value)} /></div>
                <div><label htmlFor="wl-phone" className="field-label">Mobile phone <span className="font-normal text-ink-400">(optional)</span></label><input id="wl-phone" type="tel" className="field" value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
              </div>
              <div className="mt-8"><Primary type="submit">Tell me when you reach me</Primary></div>
            </form>
          )}

          {step === 'waitlisted' && (
            <div className="text-center sm:text-left">
              <Heading sub="We'll be in touch as soon as a route reaches you. Nothing was charged and there is nothing to cancel.">You're on the list</Heading>
              <a href="/" className="btn-ghost">Back to the homepage</a>
            </div>
          )}

          {step === 'request' && (
            <div>
              <Heading sub={`${props.demo ? 'This is a demo booking. ' : ''}Josue will confirm your ${isOneTime ? 'visit' : 'start day'}${requestInfo?.start ? ` (${requestInfo.start})` : ''} and how you'd like to pay. You'll hear from us within a day.`}>Booking received</Heading>
              <a href="/" className="btn-ghost">Back to the homepage</a>
            </div>
          )}
        </div>
      </div>

      {/* ---- summary: sticky on desktop, a compact bar on mobile ---- */}
      <aside className="lg:col-span-5">
        <div className="sticky top-24 hidden rounded-xl border border-line bg-paper p-6 shadow-sm lg:block">
          <p className="text-micro font-semibold uppercase text-ink-400">Your booking</p>
          <dl className="mt-4 space-y-3 text-base">
            <div className="flex justify-between gap-4"><dt className="text-ink-500">Where</dt><dd className="text-right text-forest-900">{cityName || area?.name || (zip ? zip : '—')}</dd></div>
            <div className="flex justify-between gap-4"><dt className="text-ink-500">{isOneTime ? 'Job' : 'Plan'}</dt><dd className="text-right text-forest-900">{isOneTime ? (oneTime && oneTime.ok ? oneTime.tier.label : '—') : pkg ? pkg.name : '—'}</dd></div>
            <div className="flex justify-between gap-4"><dt className="text-ink-500">{isOneTime ? 'Visit' : 'Start'}</dt><dd className="text-right text-forest-900">{dates?.find((d) => d.date === startDate)?.label ?? '—'}</dd></div>
          </dl>
          {firstCharge !== null && (
            <div className="mt-5 border-t border-line pt-5">
              {!isOneTime && pkg && <p className="flex items-baseline justify-between"><span className="text-base text-ink-500">Monthly</span><span className="font-serif text-h3 text-forest-900">{formatCents(quote && quote.ok ? quote.monthlyCents : pkg.monthly_price_cents)}</span></p>}
              <p className="mt-1 flex justify-between text-base">
                <span className="text-ink-500">Due today</span>
                <span className="font-semibold text-forest-900">{!isOneTime && lane === 'payafter' ? 'Nothing' : formatCents(firstCharge, { forceDecimals: firstCharge % 100 !== 0 })}</span>
              </p>
              {!isOneTime && lane === 'payafter' && firstChargeOn && (
                <p className="mt-1 text-sm text-ink-500">First payment {niceDate(firstChargeOn)}</p>
              )}
            </div>
          )}
          <ul className="mt-6 space-y-2 border-t border-line pt-5 text-sm text-ink-700">
            <li className="flex gap-2"><span className="text-forest-500">✓</span>No contract, no cancellation fee</li>
            {!isOneTime && <li className="flex gap-2"><span className="text-forest-500">✓</span>Same day every week</li>}
            {props.guarantee && <li className="flex gap-2"><span className="text-forest-500">✓</span>{props.guarantee.split(':')[0]}</li>}
          </ul>
          <p className="mt-5 text-sm text-ink-500">Questions? <a href={props.phoneHref} className="link">{props.phone}</a></p>
        </div>
        {firstCharge !== null && ['price', 'day', 'details'].includes(step) && (
          <div className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-paper/95 px-5 py-3 backdrop-blur lg:hidden">
            <p className="flex items-center justify-between text-base">
              <span className="text-ink-700">{isOneTime ? (oneTime && oneTime.ok ? oneTime.tier.label : '') : `${pkg?.short_label} · ${pkg ? formatCents(quote && quote.ok ? quote.monthlyCents : pkg.monthly_price_cents) : ''}/mo`}</span>
              <span className="font-semibold text-forest-900">Today {!isOneTime && lane === 'payafter' ? 'nothing' : formatCents(firstCharge, { forceDecimals: firstCharge % 100 !== 0 })}</span>
            </p>
          </div>
        )}
      </aside>
    </div>
  );
}
