-- Revert 062. `step` goes back to last-write-wins, and the price screen's two answers and the SMS
-- tick lose their columns.
--
-- The columns are dropped rather than nulled: `track()` after this migration cannot write them,
-- and a column of nulls would read as "nobody answered" rather than "this database predates 062".
-- The rank itself lives in server/lib/funnel.ts, so reverting this file alone leaves the code and
-- the schema disagreeing — which is the correct signal, not a state to paper over.
begin;

alter table funnel_sessions drop column if exists sms_consent;
alter table funnel_sessions drop column if exists surcharge_cents;
alter table funnel_sessions drop column if exists last_cleaned;

comment on column funnel_sessions.step is null;

delete from _migrations where name = '062_funnel_furthest_step.sql';
commit;
