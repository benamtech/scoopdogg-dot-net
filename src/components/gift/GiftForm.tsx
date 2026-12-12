/**
 * The gift checkout (POST /api/gift, server/lib/gift.ts). One month of weekly scooping, paid
 * once, for somebody else's yard.
 *
 * THE WEEKS ARE COMPUTED IN THE BROWSER, NOT ON THE SERVER. Public pages are rendered on
 * demand and then held at the CDN until an admin save (server/lib/site-cache.ts), so a page can
 * be a season old. A list of weeks baked at render time would offer dates in the past. The
 * server re-checks the week it is sent anyway; this list is the convenience, not the rule.
 *
 * THE GIVER PICKS A WEEK, NOT A WEEKDAY. The first visit is the day the recipient's area is
 * already served (`service_areas.service_weekdays`), so the picker shows "Week of …" and the
 * note says "first visit in the week of …". A weekday typed here would be a promise the route
 * does not keep (F3).
 *
 * THE FORM POSTS THE CONTRACT IN api/gift.ts AND NOTHING ELSE. `package_id` is the only thing
 * that decides the price: the server reads `packages.monthly_price_cents` itself and ignores
 * any number the browser shows. The button's price is a label, never an argument.
 *
 * `idempotency_key` is minted once per mount. A second tap, a double-click, or a retry after a
 * dropped response returns the same open Stripe session instead of creating a second one.
 */
import { useEffect, useRef, useState } from 'react';
import { formatCents } from '../../shared/pricing';
import { gaClientId, gaSessionId } from '../../lib/ga';

export type GiftPackageChoice = {
  id: string;
  slug: string;
  label: string;
  monthly_cents: number;
};

export type GiftFormProps = {
  packages: GiftPackageChoice[];
  /** `gift.ends_on`, so the page can say when gifts close. */
  endsOn: string;
};

type ZipState = 'idle' | 'checking' | 'served' | 'unserved' | 'unknown' | 'failed';
type FieldError = { field?: string; message: string } | null;

/**
 * The next weeks, at least a week out, as the Monday that opens each one (YYYY-MM-DD).
 *
 * UTC, deliberately: `giftStartWeek`/`parseGiftInput` in src/shared/gift.ts judge the week in
 * UTC and refuse anything under seven days out. A picker built on the visitor's local date can
 * offer a week that is only six days away at 11pm in California, which the server would then
 * reject. Same clock on both sides, so the first option is always one the server accepts.
 */
function upcomingWeeks(count: number, leadDays: number): string[] {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + leadDays);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 7);
  }
  return out;
}

function weekLabel(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  return `Week of ${d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })}`;
}

function newKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* older browser; fall through */ }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export default function GiftForm({ packages, endsOn }: GiftFormProps) {
  const [packageId, setPackageId] = useState(packages[0]?.id ?? '');
  const [giverName, setGiverName] = useState('');
  const [giverEmail, setGiverEmail] = useState('');
  const [recipientName, setRecipientName] = useState('');
  const [address, setAddress] = useState('');
  const [city, setCity] = useState('');
  const [postalCode, setPostalCode] = useState('');
  const [message, setMessage] = useState('');
  const [startWeek, setStartWeek] = useState('');
  const [weeks, setWeeks] = useState<string[]>([]);
  const [zipState, setZipState] = useState<ZipState>('idle');
  const [zipNote, setZipNote] = useState('');
  const [checkedZip, setCheckedZip] = useState('');
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState<FieldError>(null);
  const [error, setError] = useState('');
  const idempotencyKey = useRef<string>('');
  if (!idempotencyKey.current) idempotencyKey.current = newKey();

  useEffect(() => { setWeeks(upcomingWeeks(8, 7)); }, []);

  const chosen = packages.find((p) => p.id === packageId) ?? packages[0] ?? null;
  const chosenCents = chosen?.monthly_cents ?? 0;

  const closeDate = endsOn ? new Date(`${endsOn}T12:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric' }) : '';

  async function checkZip(raw: string) {
    const zip = raw.replace(/\D/g, '').slice(0, 5);
    if (zip.length !== 5) { setZipState('idle'); setZipNote(''); return; }
    if (zip === checkedZip && (zipState === 'served' || zipState === 'unserved' || zipState === 'unknown')) return;
    setZipState('checking'); setZipNote('');
    try {
      const r = await fetch('/api/booking/zip', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ postal_code: zip }),
      });
      const j = await r.json();
      setCheckedZip(zip);
      if (j.served) {
        setZipState('served');
        setZipNote(j.area_name ? `We scoop in ${j.area_name}.` : 'We scoop there.');
        if (!city && j.area_name) setCity(String(j.area_name));
        return;
      }
      setZipState(j.known ? 'unserved' : 'unknown');
      setZipNote(j.known
        ? `We're not on a route in ${zip} yet${j.city_name ? ` (${j.city_name})` : ''}.`
        : `We don't have ${zip} on the map yet.`);
    } catch {
      // A failed check is not a verdict. The server validates the ZIP again on submit.
      setZipState('failed');
      setZipNote("We couldn't check that just now. You can still give the gift.");
    }
  }

  function onPostalChange(v: string) {
    setPostalCode(v.replace(/[^\d]/g, '').slice(0, 5));
    if (v.replace(/\D/g, '').slice(0, 5) !== checkedZip) { setZipState('idle'); setZipNote(''); }
  }

  function fieldProblem(field: string, msg: string) {
    setFieldError({ field, message: msg });
    const el = document.getElementById(`gift-${field}`);
    if (el) { el.focus(); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  }

  function fail(field: string, msg: string): false {
    fieldProblem(field, msg);
    return false;
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(''); setFieldError(null);

    const name = giverName.trim();
    const email = giverEmail.trim();
    const who = recipientName.trim();
    const street = address.trim();
    const town = city.trim();
    const zip = postalCode.trim();

    if (!packageId) return void fail('package_id', 'Pick a plan.');
    if (!name) return void fail('giver_name', 'Your name, so the note says who it is from.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return void fail('giver_email', 'A working email, for the receipt and the note.');
    if (!who) return void fail('recipient_name', 'Who is this for?');
    if (!street) return void fail('address', "The address we'll be scooping.");
    if (!town) return void fail('city', 'The city or town.');
    if (!/^\d{5}$/.test(zip)) return void fail('postal_code', 'A 5-digit ZIP code.');
    if (zipState === 'unserved' || zipState === 'unknown') return void fail('postal_code', 'We do not have a route there yet. See the areas we serve.');
    if (!startWeek) return void fail('start_week', 'Pick the week the month starts.');

    const source = new URLSearchParams(window.location.search).get('utm_source') ?? '';

    setBusy(true);
    try {
      const r = await fetch('/api/gift', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          package_id: packageId,
          giver_name: name,
          giver_email: email,
          recipient_name: who,
          address: street,
          city: town,
          postal_code: zip,
          message: message.trim(),
          start_week: startWeek,
          idempotency_key: idempotencyKey.current,
          ga_client_id: gaClientId() ?? '',
          ga_session_id: gaSessionId() ?? '',
          source,
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.url) {
        if (j.field) { fieldProblem(String(j.field), String(j.error || 'Please check that field.')); setBusy(false); return; }
        setError(String(j.error || "That didn't go through. Please try again."));
        setBusy(false);
        return;
      }
      try {
        const g = (window as unknown as { gtag?: (...a: unknown[]) => void }).gtag;
        g?.('event', 'begin_checkout', {
          currency: 'USD',
          value: chosenCents / 100,
          items: [{ item_id: 'gift', item_name: 'Gift month', item_category: 'gift' }],
        });
      } catch { /* analytics never blocks a checkout */ }
      window.location.assign(String(j.url));
    } catch {
      setError("We couldn't reach the checkout. Check your connection and try again.");
      setBusy(false);
    }
  }

  const err = (field: string) => fieldError?.field === field
    ? <p id={`gift-${field}-error`} className="mt-1.5 text-sm text-danger" role="alert">{fieldError.message}</p>
    : null;
  const bad = (field: string) => fieldError?.field === field;

  return (
    <form onSubmit={submit} noValidate className="tone-white rounded-card bg-paper p-6 shadow-lg ring-1 ring-black/5 sm:p-8">
      <fieldset>
        <legend className="field-label">Which plan?</legend>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          {packages.map((p) => {
            const on = p.id === packageId;
            return (
              <label
                key={p.id}
                className={`cursor-pointer rounded-xl border p-4 transition duration-fast has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-forest-500 ${on
                  ? 'border-forest-600 bg-forest-50 ring-1 ring-forest-600'
                  : 'border-line-strong bg-paper hover:border-forest-300'}`}
              >
                <input
                  id={on ? 'gift-package_id' : `gift-package_id-${p.slug}`}
                  type="radio"
                  name="package_id"
                  value={p.id}
                  checked={on}
                  onChange={() => setPackageId(p.id)}
                  className="sr-only"
                />
                <span className="flex items-baseline justify-between gap-3">
                  <span className="text-base font-semibold text-forest-900">{p.label}</span>
                  <span className="text-lg font-semibold text-forest-900">{formatCents(p.monthly_cents)}</span>
                </span>
                <span className="mt-1 block text-sm text-ink-500">Four weekly visits, one month</span>
              </label>
            );
          })}
        </div>
        {err('package_id')}
      </fieldset>

      <div className="mt-8 grid gap-5 sm:grid-cols-2">
        <div>
          <label className="field-label" htmlFor="gift-giver_name">Your name</label>
          <input id="gift-giver_name" className="field" value={giverName} onChange={(e) => setGiverName(e.target.value)}
            autoComplete="name" aria-invalid={bad('giver_name')} aria-describedby={bad('giver_name') ? 'gift-giver_name-error' : undefined} />
          {err('giver_name')}
        </div>
        <div>
          <label className="field-label" htmlFor="gift-giver_email">Your email</label>
          <input id="gift-giver_email" className="field" type="email" inputMode="email" value={giverEmail}
            onChange={(e) => setGiverEmail(e.target.value)} autoComplete="email"
            aria-invalid={bad('giver_email')} aria-describedby={bad('giver_email') ? 'gift-giver_email-error' : undefined} />
          {err('giver_email')}
        </div>
      </div>
      <p className="mt-2 text-sm text-ink-500">The receipt goes here, and so does the note you hand over.</p>

      <div className="mt-8 border-t border-line pt-8">
        <p className="font-serif text-h3 text-forest-900">Whose yard?</p>
        <div className="mt-5 grid gap-5 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className="field-label" htmlFor="gift-recipient_name">Their name</label>
            <input id="gift-recipient_name" className="field" value={recipientName} onChange={(e) => setRecipientName(e.target.value)}
              autoComplete="off" aria-invalid={bad('recipient_name')} aria-describedby={bad('recipient_name') ? 'gift-recipient_name-error' : undefined} />
            {err('recipient_name')}
          </div>
          <div className="sm:col-span-2">
            <label className="field-label" htmlFor="gift-address">Service address</label>
            <input id="gift-address" className="field" value={address} onChange={(e) => setAddress(e.target.value)}
              autoComplete="street-address" placeholder="Street address" aria-invalid={bad('address')} aria-describedby={bad('address') ? 'gift-address-error' : undefined} />
            {err('address')}
          </div>
          <div>
            <label className="field-label" htmlFor="gift-city">City</label>
            <input id="gift-city" className="field" value={city} onChange={(e) => setCity(e.target.value)}
              autoComplete="address-level2" aria-invalid={bad('city')} aria-describedby={bad('city') ? 'gift-city-error' : undefined} />
            {err('city')}
          </div>
          <div>
            <label className="field-label" htmlFor="gift-postal_code">ZIP code</label>
            <input id="gift-postal_code" className="field" inputMode="numeric" value={postalCode}
              onChange={(e) => onPostalChange(e.target.value)} onBlur={(e) => void checkZip(e.target.value)}
              autoComplete="postal-code" placeholder="93001" aria-invalid={bad('postal_code') || zipState === 'unserved' || zipState === 'unknown'}
              aria-describedby={bad('postal_code') ? 'gift-postal_code-error' : undefined} />
            {zipState === 'checking' && <p className="mt-1.5 text-sm text-ink-500">Checking the route…</p>}
            {zipNote && zipState !== 'checking' && (
              <p className={`mt-1.5 text-sm ${zipState === 'served' ? 'text-forest-700' : zipState === 'failed' ? 'text-ink-500' : 'text-danger'}`}>
                {zipNote}{' '}
                {(zipState === 'unserved' || zipState === 'unknown') && <a className="link" href="/areas">See where we work</a>}
              </p>
            )}
            {err('postal_code')}
          </div>
        </div>
      </div>

      <div className="mt-8 border-t border-line pt-8">
        <div className="flex items-baseline justify-between gap-4">
          <label className="field-label mb-0" htmlFor="gift-message">Add a note <span className="font-normal text-ink-500">(optional)</span></label>
          <span className={`text-sm ${message.length >= 500 ? 'font-semibold text-ink-700' : 'text-ink-500'}`}>{message.length}/500</span>
        </div>
        <textarea id="gift-message" className="field mt-2 min-h-[96px]" maxLength={500} value={message}
          onChange={(e) => setMessage(e.target.value.slice(0, 500))}
          placeholder="Merry Christmas, Dad. Stop picking up after the dog." />
      </div>

      <div className="mt-8 border-t border-line pt-8">
        <label className="field-label" htmlFor="gift-start_week">Start the week of</label>
        <select id="gift-start_week" className="field" value={startWeek} onChange={(e) => setStartWeek(e.target.value)}
          aria-invalid={bad('start_week')} aria-describedby={bad('start_week') ? 'gift-start_week-error' : undefined}>
          <option value="">{weeks.length ? 'Pick a week' : 'Choose a week'}</option>
          {weeks.map((w) => <option key={w} value={w}>{weekLabel(w)}</option>)}
        </select>
        <p className="mt-1.5 text-sm text-ink-500">Visits start that week, on the day we already serve that address, and the same day every week after. We email you the note and the start date.</p>
        {err('start_week')}
      </div>

      {error && <div role="alert" className="mt-6 rounded-md border border-danger/30 bg-danger-100 px-4 py-3 text-base text-danger">{error}</div>}

      <button type="submit" className="btn-primary btn-lg mt-7 w-full" disabled={busy}>
        {busy ? 'Opening secure checkout…' : chosen ? `Give a month — ${formatCents(chosenCents)}` : 'Give a month'}
      </button>
      <p className="mt-3 text-center text-sm text-ink-500">
        One payment. No subscription, no renewal.{closeDate ? ` Gifts close ${closeDate}.` : ''}
      </p>
    </form>
  );
}
