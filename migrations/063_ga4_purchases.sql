-- Scoop Dogg — a paid Stripe payment reaches GA4 once.
--
-- The browser tag reports a purchase while the customer is still on the page; a payment that
-- lands after the tab closed, or a renewal, has no browser to report it. The webhook sends those
-- through the Measurement Protocol, and this table is the claim that makes it idempotent: Stripe
-- retries a delivery, and MP has no idempotency key of its own. A row exists only while a purchase
-- has been sent (or is being sent); a send that failed removes it so the retry can try again.

-- rehearse: select count(*) = 0 from ga4_purchases

begin;

create table if not exists ga4_purchases (
  payment_key text primary key,
  sent_at     timestamptz not null default now()
);

comment on table ga4_purchases is
  'One row per Stripe payment key, so a webhook retry cannot double-count a purchase.';

commit;
