-- Scoop Dogg — the step column becomes what its comment always said it was, and the price screen
-- gets somewhere to keep the two answers it asks for.
--
-- `step` HAS ALWAYS BEEN DOCUMENTED AS "the furthest step reached" (021) and has never been
-- written that way. `track()` upserted it with `coalesce(excluded.step, step)`, which is
-- last-write-wins: a customer who reaches the price screen, walks back to change their ZIP and
-- re-enters it leaves the row reading `zip`. Every board number that says "how far did they get"
-- then counts a priced session as an un-started one, and the deeper the customer got before
-- changing their mind about something, the more the funnel undercounts them. The order is now
-- stated once, as `STEP_RANK` in server/lib/funnel.ts, and `track()` compares by it with
-- `array_position` — a later step only writes when its rank is higher, and a step the rank does
-- not know (`texted`, `shadow.*`) can never displace a real one. No backfill is needed: the
-- current value is a step the session genuinely reached, and the rank only ever moves forward
-- from here.
--
-- THE PRICE SCREEN ASKS TWO THINGS THE ROW COULD NOT KEEP. "When was the yard last cleaned" is
-- the answer the catch-up surcharge is computed from, and the surcharge is what the customer
-- actually saw on top of the package price. Both are answers the customer gives once and must
-- survive walking back and forward, so both are coalesced like every other answer. `surcharge_cents`
-- is a column of its own rather than folded into `price_cents_seen`, because the board has to be
-- able to say "they left over the catch-up money" and a single total cannot.
--
-- AND ONE CONSENT TICK, WITH ONE FOLLOW-UP BEHIND IT. The details screen carries a separate SMS
-- tick: email and phone are stored for ONE follow-up about this booking, and SMS only after that
-- tick. `sms_consent` is monotonic — a tick is a yes, and an untick cannot take back a yes already
-- given while the follow-up is still owed. The column defaults false so every existing row reads
-- as "no tick", which is what it is.
--
-- NO COOKIE, NO DEVICE ID, NO THIRD PARTY. 021's promise still holds; these are answers the
-- customer typed into our own form.

-- rehearse: select count(*) = 1 from information_schema.columns where table_name = 'funnel_sessions' and column_name = 'last_cleaned'
-- rehearse: select count(*) = 1 from information_schema.columns where table_name = 'funnel_sessions' and column_name = 'surcharge_cents' and data_type = 'integer'
-- rehearse: select count(*) = 1 from information_schema.columns where table_name = 'funnel_sessions' and column_name = 'sms_consent' and is_nullable = 'NO'
-- rehearse: select count(*) = 0 from funnel_sessions where surcharge_cents < 0
-- rehearse: select count(*) = 0 from funnel_sessions where sms_consent is null

begin;

-- The answer to "when was the yard last cleaned", as the customer gave it. Short labels, not
-- dates: the surcharge is banded (a couple of weeks, a month, longer) and the band is the answer.
alter table funnel_sessions add column last_cleaned text;

-- The catch-up money that was on screen, in cents, on top of the package price. Never negative:
-- a surcharge that pays the customer is a discount, and a discount is a different column.
alter table funnel_sessions
  add column surcharge_cents integer check (surcharge_cents is null or surcharge_cents >= 0);

-- The separate tick on the details screen. Default false so no existing row claims a consent it
-- was never asked for.
alter table funnel_sessions add column sms_consent boolean not null default false;

comment on column funnel_sessions.step is
  'The FURTHEST step this session reached, by the rank in server/lib/funnel.ts (STEP_RANK: zip 1, '
  'price 2, lane 3, onetime 4, day 5, details 6, review 7, consent.recorded 8) — never the last '
  'step written. A customer who walks back to change their ZIP has not un-started.';
comment on column funnel_sessions.last_cleaned is
  'When the customer said the yard was last cleaned. The band, not a date: the catch-up surcharge '
  'is priced from it, so it is kept as the answer that produced the money.';
comment on column funnel_sessions.surcharge_cents is
  'The catch-up money the price screen added on top of the package price, in cents. Separate from '
  'price_cents_seen so the board can tell the package price from the surcharge.';
comment on column funnel_sessions.sms_consent is
  'The separate one-follow-up tick from the details screen. Monotonic: a yes is never taken back '
  'by an untick. Email and phone are stored for one follow-up about this booking only; SMS only '
  'after this tick. Defaults false.';

commit;
