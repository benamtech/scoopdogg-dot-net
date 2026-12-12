/**
 * daily.ts — what has to happen on a date, whether or not anybody opens a screen.
 *
 * Until 2026-09-30 every one of these ran "when somebody reads": a due pause came back when a
 * customer or Josue opened a page, a quote expired when somebody looked at it, the card-expiry and
 * review sweeps and photo retention ran when Josue opened his board. If he did not open it, nothing
 * happened. Now one route runs them all once a day (api/cron.ts, a Vercel cron in vercel.json), and
 * the owner can run it on demand from the admin. The on-read calls stay: they cost nothing and make
 * a page accurate between runs.
 *
 * THE STEPS, each caught on its own so one failure cannot stop the rest, and each returning what
 * it changed — which is how gates/daily.mjs proves it by calling it and reading the rows:
 *   pauses            a pause past its end resumes (account.ts expireDuePauses)
 *   schedules         every live weekly plan keeps five weeks of visits ahead; a gift never
 *                     grows (it is exactly four paid visits)
 *   gift_close        a gift whose visits are all done ends as `completed`
 *   quote_expiry      a sent quote past its valid_until date expires, on Ventura's calendar
 *   quote_follow_ups  a quote opened two days ago and not approved goes on Josue's list with a
 *                     prefilled text, and he gets one email naming them. There is no SMS transport,
 *                     so the text is a link that opens his own phone's Messages with it written.
 *   gift_recovery     a draft gift Stripe says was paid but no webhook completed is completed;
 *                     one older than three days and unpaid is cancelled
 *   gift_follow_ups   a gift whose month has ended goes on the list with a subscribe link and is
 *                     mailed to Josue once; the recipient is never emailed
 *   job_review        a custom job done and paid gets the review ask, once per customer
 *   comms             card expiring, review requests after N visits, photo retention (comms.ts)
 *
 * The run is recorded in `settings.daily.last_run` so the admin can say when it last ran and what
 * it did — a job that runs silently is indistinguishable from one that does not run.
 */
import type Stripe from 'stripe';
import { db } from './db.js';
import { appendEvent } from './events.js';
import { expireDuePauses } from './account.js';
import { runCommsSweeps, sendCustomJobReviewRequests } from './comms.js';
import { sendEmail } from './notify.js';
import { reconcileOutbox } from './delivery.js';
import { sendMissedBookingNotices, expireAbandonedCheckouts } from './booking.js';
import { stripeFor } from './stripe.js';
import { completeGift } from './gift-complete.js';
import { isMissingResource } from './gift.js';
import { safeError } from './http.js';
import { purgeSite } from './site-cache.js';

export type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export const FOLLOW_UP_AFTER_DAYS = 2;

const esc = (s: string) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const first = (name: string) => name.replace(/^DEMO—/, '').trim().split(/\s+/)[0] || name;
const money = (c: number) => `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0 })}`;
export const smsHref = (phone: string, body: string) => {
  const digits = String(phone).replace(/[^\d]/g, '').replace(/^1?(\d{10})$/, '+1$1');
  return `sms:${digits}?&body=${encodeURIComponent(body)}`;
};

/** Every sent quote past its date, expired in one pass. Same rule as quotes.ts expireIfDue. */
export async function expireDueQuotes(q: Queryable = db()) {
  // One statement, so a quote cannot expire and leave its plan waiting for ever.
  const { rows } = await q.query(
    `with ex as (
       update quotes set state = 'expired', updated_at = now()
        where state = 'sent' and valid_until < (now() at time zone 'America/Los_Angeles')::date
        returning id, subscription_id, number),
     plan as (
       update subscriptions set state = 'cancelled', cancelled_at = now(), cancel_reason = 'quote expired', updated_at = now()
        where id in (select subscription_id from ex) and state = 'quote_ready')
     select * from ex`);
  for (const r of rows) {
    await appendEvent(q as never, { subjectKind: 'quote', subjectId: r.id, type: 'quote.expired', from: 'sent', to: 'expired', actorKind: 'system', payload: { by: 'daily' } });
  }
  return { expired: rows.length, numbers: rows.map((r: any) => r.number) };
}

/**
 * THE SCHEDULE ROLLS FORWARD. A booking writes the first weeks of visits and nothing wrote any more,
 * so a weekly plan would have kept billing with an empty route from about week ten. Every live weekly
 * plan is kept five weeks ahead, on its own weekly rhythm, but never past a date it is ending and
 * never onto a card that failed. A day that already has a visit in any state is left alone, so a
 * cancelled or moved visit does not come back.
 *
 * A GIFT IS NOT A PLAN AND IS NEVER TOPPED UP. It is exactly four paid visits; a gift row is
 * `active` and `weekly` while it runs, so the top-up used to keep inserting a free visit every
 * week for ever (F1). The row ends with its fourth visit (`closeFinishedGifts`, and
 * server/lib/visits.ts at the moment it completes), and this select excludes every gift.
 */
export async function extendSchedules(q: Queryable = db()) {
  const { rows } = await q.query(
    `insert into visits (subscription_id, property_id, scheduled_for, state, chargeable)
     select s.id, s.property_id, d::date, 'scheduled', false
       from subscriptions s
       join lateral (select max(scheduled_for) as last from visits v where v.subscription_id = s.id) m on m.last is not null
       cross join lateral generate_series(m.last + 7, current_date + 35, interval '7 days') d
      where s.state = 'active' and s.frequency = 'weekly' and s.payment_state <> 'past_due' and d::date > current_date
        and not jsonb_exists(s.booking_answers, 'gift')
        and not (s.cancel_at_period_end and s.current_period_end is not null and d::date > s.current_period_end::date)
        and not exists (select 1 from visits x where x.subscription_id = s.id and x.scheduled_for = d::date)
     on conflict do nothing returning id`);
  return { added: rows.length };
}

/**
 * A GIFT ENDS WITH ITS FOURTH VISIT. `state='completed'` is the codebase's word for a finished
 * one-month job (server/lib/visits.ts uses it for a one-time job's last visit), and the revenue
 * screens count `active` rows, so a gift that stayed active after its month inflated MRR (M2).
 *
 * A gift whose visits are all completed or cancelled is done; one with a visit still scheduled is
 * still running. Idempotent: the second run matches nothing.
 */
export async function closeFinishedGifts(q: Queryable = db()) {
  const { rows } = await q.query(
    `update subscriptions s set state = 'completed', updated_at = now()
      where s.state = 'active'
        and jsonb_exists(s.booking_answers, 'gift')
        and exists (select 1 from visits v where v.subscription_id = s.id)
        and not exists (select 1 from visits v
                         where v.subscription_id = s.id and v.state in ('scheduled','assigned','en_route'))
      returning s.id`);
  for (const r of rows) {
    await appendEvent(q as never, {
      subjectKind: 'subscription', subjectId: r.id, type: 'subscription.completed',
      from: 'active', to: 'completed', actorKind: 'system', payload: { by: 'daily', gift: true },
    });
  }
  return { closed: rows.length };
}

/** Quotes a customer opened FOLLOW_UP_AFTER_DAYS ago and has not approved, not yet on the list. */
export async function quoteFollowUps(q: Queryable = db(), base = 'https://scoopdogg.net', { email = true } = {}) {
  const { rows } = await q.query(
    `select qt.id, qt.number, qt.title, qt.total_cents, qt.first_viewed_at, qt.view_count, l.name, l.phone, l.request_token
       from quotes qt join leads l on l.id = qt.lead_id
      where qt.state = 'sent' and qt.first_viewed_at is not null
        and qt.first_viewed_at <= now() - ($1 || ' days')::interval
        and not exists (select 1 from events e where e.subject_kind = 'quote' and e.subject_id = qt.id and e.event_type = 'quote.follow_up_due')
      order by qt.first_viewed_at`, [String(FOLLOW_UP_AFTER_DAYS)]);
  const due = rows.map((r: any) => {
    const text = `Hi ${first(r.name)}, it's Josue from Scoop Dogg. Any questions on the quote for ${r.title || 'the job'}? Happy to walk you through it. ${base}/quote/${r.request_token}`;
    return { ...r, text, sms_href: smsHref(r.phone, text) };
  });
  for (const r of due) {
    await appendEvent(q as never, { subjectKind: 'quote', subjectId: r.id, type: 'quote.follow_up_due', actorKind: 'system', payload: { text: r.text, views: r.view_count } });
  }
  let emailed = false;
  if (email && due.length) {
    const r = await sendEmail({
      purpose: 'quote_follow_up',
      recipients: { settingKey: 'notify.lead_recipients' },
      fromName: 'Scoop Dogg',
      subject: `${due.length} quote${due.length === 1 ? '' : 's'} opened and not approved yet`,
      html: `<div style="font-family:system-ui,sans-serif;max-width:560px;font-size:16px;line-height:1.6">
        <p>${due.length === 1 ? 'This customer' : 'These customers'} opened ${due.length === 1 ? 'a quote' : 'their quotes'} ${FOLLOW_UP_AFTER_DAYS} or more days ago and ${due.length === 1 ? 'has' : 'have'} not approved yet. A short text usually settles it — tap one to open it in Messages, already written.</p>
        <ul>${due.map((d) => `<li><a href="${esc(d.sms_href)}">Text ${esc(d.name.replace(/^DEMO—/, ''))}</a> — quote #${d.number}, ${money(d.total_cents ?? 0)}</li>`).join('')}</ul>
        <p><a href="${base}/admin/quotes">Open your quotes</a></p></div>`,
    }).catch(() => null);
    emailed = !!r && r.state !== 'failed';
  }
  return { due: due.length, emailed, numbers: due.map((d) => d.number) };
}

/** Josue's list: follow-ups due and not yet marked done, still open. */
export async function nudgeList(q: Queryable = db(), base = 'https://scoopdogg.net') {
  const { rows } = await q.query(
    `select qt.id, qt.number, qt.title, qt.total_cents, qt.first_viewed_at, qt.view_count, l.name, l.phone, l.request_token,
            (select e.payload->>'text' from events e where e.subject_kind = 'quote' and e.subject_id = qt.id and e.event_type = 'quote.follow_up_due' order by e.seq desc limit 1) as text
       from quotes qt join leads l on l.id = qt.lead_id
      where qt.state = 'sent'
        and exists (select 1 from events e where e.subject_kind = 'quote' and e.subject_id = qt.id and e.event_type = 'quote.follow_up_due')
        and not exists (select 1 from events e where e.subject_kind = 'quote' and e.subject_id = qt.id and e.event_type = 'quote.nudged')
      order by qt.first_viewed_at`);
  return rows.map((r: any) => {
    const text = r.text ?? `Hi ${first(r.name)}, it's Josue from Scoop Dogg. Any questions on the quote? ${base}/quote/${r.request_token}`;
    return { ...r, text, sms_href: smsHref(r.phone, text) };
  });
}

export async function markNudged(q: Queryable, quoteId: string, by: string) {
  await appendEvent(q as never, { subjectKind: 'quote', subjectId: quoteId, type: 'quote.nudged', actorKind: 'owner', payload: { by } });
}

/**
 * THE GIFT PAGE'S OWN END DATE. `gift.ends_on` is checked in the route, but the page is held at
 * the CDN for a year and only an admin save purges it. So the daily run flips the switch and
 * purges: after this step the route answers 301 even if nobody opens the admin. A purge that the
 * runtime cannot do is reported, not swallowed; the route still answers 301 on the next render.
 */
async function giftKillSwitch() {
  const { rows } = await db().query(`select key, value from settings where key in ('gift.enabled','gift.ends_on')`);
  const map = new Map(rows.map((r: { key: string; value: unknown }) => [r.key, r.value]));
  const enabled = map.get('gift.enabled') === true;
  const endsOn = typeof map.get('gift.ends_on') === 'string' ? String(map.get('gift.ends_on')) : null;
  if (!enabled || !endsOn) return { changed: false, reason: enabled ? 'no end date' : 'already off' };
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
  if (today <= endsOn) return { changed: false, ends_on: endsOn };
  await db().query(
    `update settings set value = 'false'::jsonb, updated_by = 'daily:gift', updated_at = now() where key = 'gift.enabled'`);
  const purge = await purgeSite().catch(() => ({ purged: false, reason: 'purge threw' }));
  return { changed: true, ends_on: endsOn, purged: purge.purged, reason: purge.reason };
}

/**
 * GIFTS WHOSE MONTH HAS ENDED. Read-only in what it changes about a customer, but not silent:
 * the list is mailed to Josue once per gift.
 *
 * A gift is four weekly visits bought by somebody else, and the recipient never gave us an
 * address, so v1 does not email them. The only way a gift becomes a plan is a person asking:
 * the giver, the recipient, or Josue. This list is that prompt, with the package's own subscribe
 * URL already built.
 *
 * THE SCHEDULE IS THE STORE. gift-complete.ts records `gift.follow_up_scheduled` with the date
 * and the subscribe URL when the gift is paid. A gift appears here from the day its month ends
 * until somebody records `gift.follow_up_due` (nothing writes that yet; the list is read-only),
 * so the prompt survives a deploy and a cache.
 *
 * AND IT IS SHOWN, NOT MERELY STORED (M4). The result used to live only in
 * `settings.daily.last_run`, which the admin prints as "at/by" and nobody reads. The run now
 * emails the due list to the owner — once per gift, recorded as `gift.follow_up_noticed`, so a
 * second run the same day is silent. The list itself keeps returning the same gifts.
 *
 * A COMPLETED GIFT IS STILL A CONVERSION. F1 ends the row at its fourth visit, which is about a
 * week before `follow_up_on`; filtering on `state='active'` would have hidden every gift at the
 * exact moment it became worth following up.
 */
export async function giftFollowUps(q: Queryable = db(), base = 'https://scoopdogg.net', { email = true } = {}) {
  type Row = {
    id: string; recipient_name: string; starts_on: string; package_slug: string | null;
    package_label: string | null; follow_up_on: string | null;
  };
  const { rows } = await q.query(
    `select s.id, c.name as recipient_name, s.starts_on::text as starts_on,
            s.booking_answers->'gift'->>'package_slug' as package_slug,
            s.booking_answers->'gift'->>'package_label' as package_label,
            s.booking_answers->'gift'->>'follow_up_on' as follow_up_on
       from subscriptions s join customers c on c.id = s.customer_id
      where s.state in ('active', 'completed')
        and jsonb_exists(s.booking_answers, 'gift')
        and (s.booking_answers->'gift'->>'follow_up_on')::date <= current_date
        and not exists (select 1 from events e
                         where e.subject_kind = 'subscription' and e.subject_id = s.id
                           and e.event_type = 'gift.follow_up_due')
      order by (s.booking_answers->'gift'->>'follow_up_on')::date, c.name`);
  const gifts = (rows as Row[]).map((r) => ({
    id: r.id,
    recipient_name: r.recipient_name,
    starts_on: r.starts_on,
    follow_up_on: r.follow_up_on,
    package_label: r.package_label,
    subscribe_url: `${base}/book?service=weekly-pooper-scooper-service&package=${encodeURIComponent(String(r.package_slug ?? ''))}&utm_source=gift-followup`,
  }));

  let emailed = false;
  if (email && gifts.length) {
    const { rows: noticed } = await q.query(
      `select distinct subject_id from events
        where subject_kind = 'subscription' and event_type = 'gift.follow_up_noticed'
          and subject_id = any($1::uuid[])`, [gifts.map((g) => g.id)]);
    const seen = new Set(noticed.map((r: { subject_id: string }) => r.subject_id));
    const fresh = gifts.filter((g) => !seen.has(g.id));
    if (fresh.length) {
      const sent = await sendEmail({
        purpose: 'owner_notice',
        recipients: { settingKey: 'notify.lead_recipients' },
        fromName: 'Scoop Dogg',
        subject: `${fresh.length} gift${fresh.length === 1 ? '' : 's'} finished — a plan is the next step`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;font-size:16px;line-height:1.6">
          <p>${fresh.length === 1 ? 'A gift has' : 'These gifts have'} finished ${fresh.length === 1 ? 'its' : 'their'} paid month. The recipient was never emailed, so the ask is yours (or theirs):</p>
          <ul>${fresh.map((g) => `<li>${esc(g.recipient_name)} — ${esc(g.package_label ?? 'weekly scooping')}, started ${esc(g.starts_on)}. <a href="${base}${g.subscribe_url}">Book the same plan</a></li>`).join('')}</ul>
          <p style="color:#5B6660;font-size:14px">This note is sent once per gift. The list stays on the daily run until it is marked done.</p></div>`,
      }).catch(() => null);
      emailed = !!sent && sent.state !== 'failed';
      if (emailed) {
        for (const g of fresh) {
          await appendEvent(q as never, {
            subjectKind: 'subscription', subjectId: g.id, type: 'gift.follow_up_noticed',
            actorKind: 'system', payload: { by: 'daily', subscribe_url: g.subscribe_url },
          });
        }
      }
    }
  }
  return { due: gifts.length, gifts, emailed };
}

/**
 * A PAID GIFT WITH NO WEBHOOK HAS A SECOND WAY HOME (M1). The webhook and the return page both
 * call completeGift, but a lost delivery with no return visit left a draft row with no visits and
 * no mail for ever — invisible except as a `gift:<uuid>` phone in the admin's recent list.
 *
 * Mirrors `expireAbandonedCheckouts`: read the session Stripe actually holds, complete a paid
 * one, and cancel a draft that is older than three days and still unpaid. Nothing is charged
 * here; it only asks Stripe what already happened.
 */
export async function recoverGiftCheckouts(q: Queryable = db()) {
  const { rows } = await q.query(
    `select s.id, s.livemode, s.booking_answers->>'checkout_session' as session, s.created_at
       from subscriptions s
      where s.state = 'draft' and jsonb_exists(s.booking_answers, 'gift')
      order by s.created_at`);
  let completed = 0, cancelled = 0;
  for (const r of rows as { id: string; livemode: boolean; session: string | null; created_at: string | Date }[]) {
    const mode: 'live' | 'test' = r.livemode ? 'live' : 'test';
    let session: Stripe.Checkout.Session | null = null;
    if (r.session) {
      try {
        session = await stripeFor(mode).checkout.sessions.retrieve(r.session);
      } catch (e) {
        // A Stripe outage is not evidence the session is gone; try again tomorrow.
        if (!isMissingResource(e)) { safeError('daily:gift-recovery-retrieve', e); continue; }
      }
    }
    if (session?.status === 'complete' && session.payment_status === 'paid') {
      try {
        await completeGift(r.id, String(session.id), mode);
        completed++;
      } catch (e) {
        safeError('daily:gift-recovery', e);
      }
      continue;
    }
    const ageDays = (Date.now() - new Date(r.created_at).getTime()) / 86_400_000;
    let abandoned = !session || session.status === 'expired' || ageDays > 3;
    // A session Stripe still calls open can still take money; expire it before the row goes, or
    // leave both alone. Stripe's own expiry is 24 hours, so this is the belt to that braces.
    if (abandoned && session?.status === 'open') {
      abandoned = Boolean(await stripeFor(mode).checkout.sessions.expire(String(session.id)).catch(() => null));
    }
    if (abandoned) {
      await q.query(
        `update subscriptions set state = 'cancelled', cancelled_at = now(),
                cancel_reason = 'gift checkout abandoned', updated_at = now()
          where id = $1 and state = 'draft'`, [r.id]);
      cancelled++;
    }
  }
  return { completed, cancelled };
}

/**
 * A MESSAGE TO JOSUE THAT DID NOT ARRIVE IS AMTECH'S TO FIX, AND AMTECH HEARS IT THE SAME DAY.
 * `delivering` used to sit for ever on every row because nothing read the provider on a schedule;
 * the step above does now, and this turns a bounce or a refusal into one email to us.
 */
export async function alertUndelivered(q: Queryable = db()) {
  const { rows } = await q.query(
    `select purpose, coalesce(last_error, last_event, state) as why, count(*)::int as n from outbox
      where state in ('failed', 'abandoned') and created_at > now() - interval '25 hours'
        and purpose in ('lead', 'contact', 'quote_request', 'quote_accepted', 'booking_owner', 'waitlist_owner', 'subscription_change', 'owner_payment', 'owner_notice', 'booking_welcome')
      group by 1, 2`);
  if (!rows.length) return { undelivered: 0 };
  const total = rows.reduce((a: number, r: any) => a + r.n, 0);
  await sendEmail({
    purpose: 'ops_alert',
    recipients: { settingKey: 'notify.lead_cc' },
    fromName: 'Scoop Dogg site',
    subject: `Scoop Dogg: ${total} message${total === 1 ? '' : 's'} did not arrive`,
    html: `<ul>${rows.map((r: any) => `<li>${esc(r.purpose)}: ${r.n} (${esc(String(r.why))})</li>`).join('')}</ul>`,
  });
  return { undelivered: total };
}

type Step = [string, () => Promise<unknown>];

export async function runDaily(opts: { base?: string; by: string }) {
  const base = opts.base ?? 'https://scoopdogg.net';
  const started = new Date();
  const out: Record<string, unknown> = {};
  const steps: Step[] = [
    ['pauses', () => expireDuePauses()],
    ['schedules', () => extendSchedules()],
    ['gift_close', () => closeFinishedGifts()],
    ['quote_expiry', () => expireDueQuotes()],
    ['abandoned_checkouts', () => expireAbandonedCheckouts()],
    ['gift_recovery', () => recoverGiftCheckouts()],
    ['quote_follow_ups', () => quoteFollowUps(db(), base)],
    ['gift_follow_ups', () => giftFollowUps(db(), base)],
    ['gift_kill_switch', () => giftKillSwitch()],
    ['job_review', () => sendCustomJobReviewRequests()],
    ['comms', () => runCommsSweeps()],
    // Mail last, so it reads what the steps above just sent.
    ['missed_booking_notices', () => sendMissedBookingNotices()],
    ['delivery', () => reconcileOutbox(200)],
    ['undelivered_alert', () => alertUndelivered()],
  ];
  for (const [name, fn] of steps) {
    try { out[name] = (await fn()) ?? { ok: true }; }
    catch (e) { safeError(`daily:${name}`, e); out[name] = { error: true }; }
  }
  const record = { at: started.toISOString(), by: opts.by, ms: Date.now() - started.getTime(), results: out };
  await db().query(
    `insert into settings (key, value, updated_by) values ('daily.last_run', $1::jsonb, $2)
       on conflict (key) do update set value = excluded.value, updated_by = $2, updated_at = now()`,
    [JSON.stringify(record), opts.by]).catch((e) => safeError('daily:record', e));
  return record;
}
