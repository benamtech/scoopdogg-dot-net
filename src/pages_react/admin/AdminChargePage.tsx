/**
 * Charge for a job — the screen Josue opens when a customer says yes in the yard.
 *
 * Built for a phone first (one column, full-width targets): who, what, send, and the link. The
 * send is one request to `charge-for-job`, which makes the lead, the one-line quote and the
 * capability link on the same rail as every other quote. There is no Checkout call here and no
 * fee talk: the customer pays on Scoop Dogg's site, and the money lands with the rest of the jobs.
 *
 * The weekly plan is the exception and is not charged here — it hands off to the existing invite
 * form, prefilled, because a plan is a subscription and the invite is the thing that sets it up.
 */
import { useEffect, useMemo, useRef, useState, type InputHTMLAttributes } from 'react';
import AdminLayout from '../../components/admin/AdminLayout';
import { adminApi, type ChargeForJobResult, type CustomerRow, type RateCard } from '../../lib/adminApi';
import { chargeAmountProblem, money } from '../../shared/quote-math';
import { isDialable, phoneDigits, sameCustomerIdentity } from '../../shared/contact';

type Step = 'who' | 'what' | 'send' | 'result';
type Mode = 'rate' | 'custom' | 'plan';

const BLANK = { name: '', phone: '', email: '', address: '', postal_code: '' };
const card = 'bg-white rounded-card shadow-card p-5 sm:p-6';
const primary = 'btn-primary w-full sm:w-auto';
const secondary = 'btn bg-cream text-dark hover:bg-sage-light w-full sm:w-auto';

/** Dollars typed on a phone -> cents. `NaN` is the only "not a number yet" answer. */
const toCents = (s: string) => {
  const n = Number(String(s).trim().replace(/[$,]/g, ''));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : NaN;
};
const emailOk = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());

/**
 * One per form submit, kept across a retry. `crypto.randomUUID` is absent on the insecure
 * context a phone can be on, so the fallback is still a stable id, never a shared one.
 */
const newRequestId = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto
  ? crypto.randomUUID()
  : `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

/** Clipboard with a fallback for the non-secure context a phone can be on. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const done = document.execCommand('copy');
    document.body.removeChild(ta);
    return done;
  }
}

function Field({ label, hint, className, ...props }: { label: string; hint?: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block">
      <span className="field-label">
        {label}
        {hint && <span className="font-normal text-ink-400"> {hint}</span>}
      </span>
      <input className={className ? `field ${className}` : 'field'} {...props} />
    </label>
  );
}

const MODES: { key: Mode; label: string; hint: string }[] = [
  { key: 'rate', label: 'A price from the rate card', hint: 'Pick the service and the tier.' },
  { key: 'custom', label: 'A one-time amount', hint: 'Type the price you agreed and what it is for.' },
  { key: 'plan', label: 'A weekly plan', hint: 'Hands off to the invite form, prefilled.' },
];

export default function AdminChargePage() {
  const [step, setStep] = useState<Step>('who');
  const [form, setForm] = useState({ ...BLANK });
  const [customerId, setCustomerId] = useState('');
  const [customers, setCustomers] = useState<CustomerRow[] | null>(null);

  const [mode, setMode] = useState<Mode>('rate');
  const [rateCard, setRateCard] = useState<RateCard | null>(null);
  const [cardError, setCardError] = useState('');
  const [serviceSlug, setServiceSlug] = useState('');
  const [tierId, setTierId] = useState('');
  const [rateAmount, setRateAmount] = useState('');
  const [ownAmount, setOwnAmount] = useState(false);
  const [customAmount, setCustomAmount] = useState('');
  const [customDescription, setCustomDescription] = useState('');
  const [planPrice, setPlanPrice] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ChargeForJobResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [canShare, setCanShare] = useState(false);
  const [origin, setOrigin] = useState('');
  // One key per form, for the life of the screen. A retried Send on a weak phone signal returns
  // the first link instead of making a second job; an edit gets its own key, and editing back to
  // an earlier form returns that form's job rather than making a third (b8-fix F3, F16, F26).
  const sentIds = useRef(new Map<string, string>());
  // The picked customer's record was overtyped, so the job is somebody else (F23).
  const [pickNote, setPickNote] = useState('');
  // What the ZIP says before the link is made, not after (b8-fix F11).
  const [zipNote, setZipNote] = useState('');

  useEffect(() => {
    setCanShare(typeof navigator !== 'undefined' && typeof navigator.share === 'function');
    setOrigin(window.location.origin);
    adminApi.customers().then((r) => setCustomers(r.customers)).catch(() => setCustomers([]));
    adminApi.rateCard()
      .then((r) => {
        setRateCard(r);
        const first = r.services.find((s) => s.kind === 'one_time' && s.status !== 'retired');
        if (first) setServiceSlug(first.slug);
      })
      .catch((e) => setCardError((e as Error).message));
  }, []);

  // The funnel's own ZIP answer, asked on the "who" step so a typo or a long drive is known
  // before the link goes out — and recorded on the lead (b8-fix F11).
  useEffect(() => {
    const zip = form.postal_code.trim();
    if (!/^\d{5}$/.test(zip)) { setZipNote(''); return; }
    let live = true;
    fetch('/api/booking/zip', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ postal_code: zip }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((a: { served?: boolean; known?: boolean; city_name?: string } | null) => {
        if (!live || !a) return;
        setZipNote(a.served ? '' : a.known
          ? `We do not have a route in ${a.city_name ?? 'that area'} yet. Fine — just a longer drive.`
          : 'That ZIP is not one we know. Fine — just check it, and expect a longer drive.');
      })
      .catch(() => { /* the server still flags it when the link is made */ });
    return () => { live = false; };
  }, [form.postal_code]);

  const services = useMemo(() => {
    const all = (rateCard?.services ?? []).filter((s) => s.status !== 'retired');
    const oneTime = all.filter((s) => s.kind === 'one_time');
    return oneTime.length ? oneTime : all;
  }, [rateCard]);

  const tiers = useMemo(
    () => (rateCard?.tiers ?? []).filter((t) => t.service_slug === serviceSlug && t.status !== 'retired'),
    [rateCard, serviceSlug],
  );
  const tier = tiers.find((t) => t.id === tierId) ?? null;
  const serviceName = services.find((s) => s.slug === serviceSlug)?.name ?? '';

  const amountText = mode === 'rate' ? rateAmount : mode === 'custom' ? customAmount : '';
  const amountCents = toCents(amountText);
  const description = mode === 'rate'
    ? (tier ? `${serviceName} — ${tier.label}` : '')
    : customDescription.trim();

  const phone = phoneDigits(form.phone);
  // The server requires exactly ten digits; a longer number used to pass here and fail on Send.
  const phoneOk = phone.length === 0 || phone.length === 10;
  const whoOk = form.name.trim().length >= 2
    && phoneOk
    && (phone.length === 10 || emailOk(form.email))
    && form.address.trim().length >= 3
    && /^\d{5}$/.test(form.postal_code.trim());

  // The same rule the server enforces, including Stripe's $0.50 floor (b8-fix F7/F12).
  const amountProblem = chargeAmountProblem(amountCents);
  const whatOk = mode === 'rate'
    ? Boolean(tier) && !amountProblem
    : mode === 'custom'
      ? description.length >= 2 && description.length <= 300 && !amountProblem
      : emailOk(form.email);

  // The picked customer's record, while the typed contact still matches it.
  const picked = customerId ? (customers ?? []).find((x) => x.id === customerId) ?? null : null;

  const pickCustomer = (id: string) => {
    setCustomerId(id);
    setPickNote('');
    const c = customers?.find((x) => x.id === id);
    if (!c) return;
    setForm({
      name: c.name,
      // `customers.phone` holds `email:<address>` for an email-only person: it is not a number
      // and must never be typed into the phone box (b8-fix3 F22).
      phone: isDialable(c.phone) ? c.phone : '',
      email: c.email ?? '',
      address: c.address ?? '',
      postal_code: c.postal_code ?? '',
    });
  };

  // Typing over the name, phone or email after a pick means the job is for somebody else, so the
  // picked record goes — otherwise the deposit Checkout reuses that person's Stripe customer
  // (b8-fix3 F23). The address and ZIP may still be the picked property's.
  const editIdentity = (patch: Partial<typeof form>) => {
    const next = { ...form, ...patch };
    setForm(next);
    if (picked && !sameCustomerIdentity(picked, next)) {
      setCustomerId('');
      setPickNote(`The name, phone or email no longer match ${picked.name}, so this job is not attached to their record.`);
    }
  };

  const chooseService = (slug: string) => {
    setServiceSlug(slug);
    setTierId('');
    setRateAmount('');
    setOwnAmount(false);
  };

  const chooseTier = (id: string) => {
    setTierId(id);
    const t = tiers.find((x) => x.id === id);
    setRateAmount(t?.price_cents != null ? String(t.price_cents / 100) : '');
  };

  // The invite form needs the customer's details; a URL does not (b8-fix F4). GA4 on every page
  // would otherwise receive a name, phone, email and home address in `page_location`.
  const openInvite = () => {
    const prefill = {
      name: form.name.trim(), phone: form.phone.trim(), email: form.email.trim(),
      address: form.address.trim(), price: planPrice.trim(),
    };
    try { sessionStorage.setItem('sd-invite-prefill', JSON.stringify(prefill)); } catch { /* the form still opens blank */ }
    window.location.href = '/admin/customers';
  };

  // Only a price the rate card set is sent as a tier; a typed amount is the owner's own (F8).
  const tierIdForSend = mode === 'rate' && !ownAmount && tier?.price_cents != null ? tier.id : undefined;

  const link = result
    ? (/^https?:\/\//i.test(result.url) ? result.url : `${origin}${result.url}`)
    : '';
  const shownCents = result?.quote.quote.total_cents ?? amountCents;

  const send = async () => {
    const body = {
      name: form.name.trim(),
      phone: form.phone.trim(),
      email: form.email.trim(),
      address: form.address.trim(),
      postal_code: form.postal_code.trim(),
      description,
      amount_cents: amountCents,
      // Only while the typed contact is still the picked customer (b8-fix3 F23). Checked again
      // here because the field edit that would clear it is a state update.
      ...(picked && sameCustomerIdentity(picked, form) && { customer_id: picked.id }),
      ...(tierIdForSend && { tier_id: tierIdForSend }),
    };
    // One key per form. The same form retried (a lost response on a weak signal) returns the
    // first link; an edited form gets its own key, and the server refuses the old key with a
    // different form rather than showing one amount and charging another (b8-fix2 F16).
    const formKey = JSON.stringify(body);
    setBusy(true);
    setError('');
    try {
      let id = sentIds.current.get(formKey);
      if (!id) { id = newRequestId(); sentIds.current.set(formKey, id); }
      const r = await adminApi.chargeForJob({ ...body, request_id: id });
      setResult(r);
      setStep('result');
    } catch (e) {
      const message = (e as Error).message;
      // A fetch that never got an answer is not a refusal: the first job may exist and be live.
      // Saying so is the only honest thing the screen can do (b8-fix3 F26).
      setError(e instanceof TypeError
        ? 'The link may have gone through. Check Quotes before sending again.'
        : message);
      // The key already belongs to a different form (a stale tab, a changed normalization).
      // Retrying the same key can only fail again; the next tap must send a new one.
      if (/form changed/i.test(message)) sentIds.current.delete(formKey);
    } finally {
      setBusy(false);
    }
  };

  const share = async () => {
    if (!result) return;
    try {
      await navigator.share({
        title: `Scoop Dogg quote #${result.number}`,
        text: result.quote.quote.title || 'Your Scoop Dogg quote',
        url: link,
      });
    } catch {
      // Cancelling the share sheet is not an error.
    }
  };

  const copy = async () => {
    if (!link) return;
    const done = await copyText(link);
    setCopied(done);
    if (done) window.setTimeout(() => setCopied(false), 2500);
  };

  const restart = () => {
    setStep('who');
    setForm({ ...BLANK });
    setCustomerId('');
    setMode('rate');
    setTierId('');
    setRateAmount('');
    setOwnAmount(false);
    setCustomAmount('');
    setCustomDescription('');
    setPlanPrice('');
    setResult(null);
    setError('');
    setCopied(false);
    sentIds.current.clear();
    setPickNote('');
    setZipNote('');
  };

  const stepLabel = step === 'who' ? 'Who' : step === 'what' ? 'What' : step === 'send' ? 'Send' : 'Done';
  const stepNumber = step === 'result' ? 3 : step === 'who' ? 1 : step === 'what' ? 2 : 3;
  const firstName = form.name.trim().split(/\s+/)[0] || 'them';

  return (
    <AdminLayout>
      <div className="mx-auto max-w-xl" data-charge-screen>
        <div className="mb-4">
          <h1 className="font-serif text-2xl text-dark sm:text-3xl">Charge for a job</h1>
          <p className="mt-1 text-sm text-dark/60">A one-time job closed on the phone. The customer pays on Scoop Dogg&rsquo;s site.</p>
        </div>

        <p className="mb-4 text-xs font-semibold uppercase tracking-wider text-forest" data-charge-step>
          {step === 'result' ? 'Done' : `Step ${stepNumber} of 3 · ${stepLabel}`}
        </p>

        {step === 'who' && (
          <div className={card}>
            <h2 className="font-serif text-xl text-dark">Who is it for?</h2>

            <label className="mt-4 block">
              <span className="field-label">Existing customer</span>
              <select className="field" value={customerId} onChange={(e) => pickCustomer(e.target.value)}>
                <option value="">Someone new</option>
                {(customers ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}{isDialable(c.phone) ? ` · ${c.phone}` : c.email ? ` · ${c.email}` : ''}
                  </option>
                ))}
              </select>
            </label>
            {pickNote && (
              <p className="mt-2 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-700" data-pick-note>{pickNote}</p>
            )}

            <div className="mt-4 flex flex-col gap-4">
              <Field label="Their name" autoComplete="name" value={form.name}
                onChange={(e) => editIdentity({ name: e.target.value })} />
              <Field label="Mobile phone" hint="(or email)" type="tel" inputMode="tel" autoComplete="tel" value={form.phone}
                onChange={(e) => editIdentity({ phone: e.target.value })} />
              <Field label="Email" hint="(optional)" type="email" inputMode="email" autoComplete="email" value={form.email}
                onChange={(e) => editIdentity({ email: e.target.value })} />
              <Field label="Service address" autoComplete="street-address" value={form.address}
                onChange={(e) => setForm({ ...form, address: e.target.value })} />
              <Field label="ZIP code" hint="(5 digits)" inputMode="numeric" autoComplete="postal-code" maxLength={5}
                value={form.postal_code} onChange={(e) => setForm({ ...form, postal_code: e.target.value })} />
            </div>

            {!whoOk && (
              <p className="mt-3 text-sm text-dark/60">A name, a 10-digit phone or an email, the address and a 5-digit ZIP.</p>
            )}
            {zipNote && (
              <p className="mt-3 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-700">{zipNote}</p>
            )}
            <div className="mt-5">
              <button type="button" className={primary} disabled={!whoOk} onClick={() => setStep('what')}>Next: what is it?</button>
            </div>
          </div>
        )}

        {step === 'what' && (
          <div className={card}>
            <h2 className="font-serif text-xl text-dark">What is the job?</h2>
            <p className="mt-1 text-sm text-dark/60">{form.name}{form.address ? ` · ${form.address}` : ''}</p>

            <div className="mt-4 flex flex-col gap-2">
              {MODES.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => setMode(m.key)}
                  aria-pressed={mode === m.key}
                  className={`rounded-xl border px-4 py-3.5 text-left transition-colors ${
                    mode === m.key ? 'border-forest bg-forest/5' : 'border-line bg-white hover:bg-cream'
                  }`}
                >
                  <span className="block text-base font-semibold text-dark">{m.label}</span>
                  <span className="block text-sm text-dark/60">{m.hint}</span>
                </button>
              ))}
            </div>

            {mode === 'rate' && (
              <div className="mt-4 flex flex-col gap-4">
                {cardError && <p className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800">The rate card did not load ({cardError}). Use a one-time amount.</p>}
                <label className="block">
                  <span className="field-label">Service</span>
                  <select className="field" value={serviceSlug} onChange={(e) => chooseService(e.target.value)}>
                    <option value="">Choose</option>
                    {services.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
                  </select>
                </label>
                <label className="block">
                  <span className="field-label">Tier</span>
                  <select className="field" value={tierId} onChange={(e) => chooseTier(e.target.value)} disabled={!serviceSlug}>
                    <option value="">Choose</option>
                    {tiers.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}{t.price_cents != null ? ` — ${money(t.price_cents)}` : ' — quote'}
                      </option>
                    ))}
                  </select>
                </label>
                <Field label="Amount" hint="(from the rate card)" inputMode="decimal" value={rateAmount}
                  disabled={!ownAmount}
                  onChange={(e) => setRateAmount(e.target.value)}
                  className="disabled:bg-cream disabled:text-ink-500" />
                <label className="flex items-center gap-3 rounded-xl border border-line px-4 py-3.5">
                  <input type="checkbox" className="h-5 w-5 accent-forest-700" checked={ownAmount}
                    onChange={(e) => {
                      const on = e.target.checked;
                      setOwnAmount(on);
                      // Unticking means "the rate card's price", not whatever was typed (F8).
                      if (!on) setRateAmount(tier?.price_cents != null ? String(tier.price_cents / 100) : '');
                    }} />
                  <span className="text-base text-dark">Custom amount</span>
                </label>
              </div>
            )}

            {mode === 'custom' && (
              <div className="mt-4 flex flex-col gap-4">
                <Field label="Amount" inputMode="decimal" placeholder="350" value={customAmount}
                  onChange={(e) => setCustomAmount(e.target.value)} />
                <Field label="What it is for" hint="(one line the customer sees)" maxLength={300}
                  placeholder="Haul away a pile of yard waste" value={customDescription}
                  onChange={(e) => setCustomDescription(e.target.value)} />
              </div>
            )}

            {mode === 'plan' && (
              <div className="mt-4 flex flex-col gap-4">
                <Field label="What they pay you now, a month" hint="(optional)" inputMode="decimal" placeholder="120"
                  value={planPrice} onChange={(e) => setPlanPrice(e.target.value)} />
                <p className="text-sm text-dark/60">
                  This opens the invite form with their details filled in. The plan is set up there.
                </p>
                {emailOk(form.email) ? (
                  <button type="button" className={primary} onClick={openInvite}>Open the invite form</button>
                ) : (
                  <>
                    <button type="button" className={primary} disabled>Open the invite form</button>
                    <p className="text-sm text-dark/60">Go back and add an email — the invite is sent by email.</p>
                  </>
                )}
              </div>
            )}

            {mode !== 'plan' && !whatOk && (
              <p className="mt-3 text-sm text-dark/60">
                {Number.isFinite(amountCents) && amountProblem
                  ? amountProblem
                  : mode === 'rate' ? 'Pick a tier, and a price if the tier has none.' : 'An amount and one line about the job.'}
              </p>
            )}

            <div className="mt-5 flex flex-col gap-2 sm:flex-row">
              <button type="button" className={secondary} onClick={() => setStep('who')}>Back</button>
              {mode !== 'plan' && (
                <button
                  type="button"
                  className={primary}
                  disabled={!whatOk}
                  onClick={() => setStep('send')}
                >
                  Next: send
                </button>
              )}
            </div>
          </div>
        )}

        {step === 'send' && (
          <div className={card}>
            <h2 className="font-serif text-xl text-dark">Send the link</h2>
            <dl className="mt-4 space-y-2 text-base">
              <div className="flex justify-between gap-4"><dt className="text-dark/60">Who</dt><dd className="text-right text-dark">{form.name}<span className="block text-sm text-dark/60">{form.phone || form.email}</span></dd></div>
              <div className="flex justify-between gap-4"><dt className="text-dark/60">Where</dt><dd className="text-right text-dark">{form.address}<span className="block text-sm text-dark/60">{form.postal_code}</span></dd></div>
              <div className="flex justify-between gap-4"><dt className="text-dark/60">Job</dt><dd className="text-right text-dark">{description}</dd></div>
              <div className="flex justify-between gap-4 border-t border-line pt-2"><dt className="text-dark/60">Amount</dt><dd className="font-serif text-xl text-dark">{Number.isFinite(amountCents) ? money(amountCents) : '—'}</dd></div>
            </dl>

            {error && <p role="alert" className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>}

            <div className="mt-5 flex flex-col gap-2 sm:flex-row">
              <button type="button" className={secondary} disabled={busy} onClick={() => setStep('what')}>Back</button>
              <button type="button" className={primary} disabled={busy} onClick={send} data-charge-send>
                {busy ? 'Sending…' : `Send ${firstName} the link`}
              </button>
            </div>
            <p className="mt-3 text-sm text-dark/60">
              Payment goes through Scoop Dogg&rsquo;s site, so it lands with the rest of your jobs.
            </p>
          </div>
        )}

        {step === 'result' && result && (
          <div className={card} data-charge-result>
            <h2 className="font-serif text-xl text-dark">Link ready for {firstName}</h2>
            <p className="mt-1 text-sm text-dark/60">
              Quote #{result.number} · {Number.isFinite(shownCents) ? money(shownCents) : ''}
            </p>

            <input readOnly className="field mt-4 font-mono text-sm" value={link}
              onFocus={(e) => e.currentTarget.select()} aria-label="Quote link" />

            <div className="mt-4 flex flex-col gap-2 sm:flex-row">
              {canShare && (
                <button type="button" className={primary} onClick={share}>Share</button>
              )}
              <button type="button" className={canShare ? secondary : primary} onClick={copy}>
                {copied ? 'Copied' : 'Copy the link'}
              </button>
            </div>

            <p className="mt-4 text-sm text-dark/70">
              {!form.email.trim() || result.email === 'none'
                ? 'No email was given, so the link is yours to share.'
                : result.email === 'failed'
                  ? 'The email did not go out — share the link yourself.'
                  : result.email === 'unknown'
                    ? 'The email may not have gone out — check Quotes, or share the link yourself.'
                    : `Emailed to ${form.email}.`}
            </p>

            {result.out_of_area && (
              <p className="mt-2 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-700">
                That ZIP is outside the usual routes. Still fine — just a longer drive.
              </p>
            )}

            <p className="mt-4 text-sm text-dark/60">
              Payment goes through Scoop Dogg&rsquo;s site, so it lands with the rest of your jobs.
            </p>

            <div className="mt-5">
              <button type="button" className={secondary} onClick={restart}>Charge another job</button>
            </div>
          </div>
        )}
      </div>
    </AdminLayout>
  );
}
