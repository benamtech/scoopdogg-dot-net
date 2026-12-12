-- Scoop Dogg — one tap on "Charge for a job" is one job, and an out-of-area ZIP is on the record.
--
-- WHAT WAS WRONG (b8-fix F3, F11).
--   chargeForJob made a new lead every time it was called. On a phone in a yard the first
--   response is lost, the owner taps Send again, and two live links go out — the customer can pay
--   both. The screen now makes a `request_id` when the Send step opens; the unique index below
--   makes a repeat return the first lead (and its quote) instead of making a second.
--   `out_of_area` was only in the response, shown after the link had gone. It is a property of
--   the lead, so a typo ZIP or a long drive is on the record.
--   `charge_result` is what the first tap actually did (whether the email went), so the replay
--   answers with the same facts rather than guessing.

-- rehearse: select count(*) = 0 from leads where request_key is not null

begin;

alter table leads add column if not exists request_key text;
alter table leads add column if not exists out_of_area boolean not null default false;
alter table leads add column if not exists charge_result jsonb;

create unique index if not exists leads_request_key_idx on leads (request_key) where request_key is not null;

comment on column leads.request_key is
  'One idempotency key per "Charge for a job" form submit. Unique while not null, so a retried '
  'tap returns the lead it already made.';
comment on column leads.out_of_area is
  'The ZIP was known but not served, or not known at all. The job is still allowed; this is the '
  'flag the lead list and the charge screen read.';
comment on column leads.charge_result is
  'What the first charge-for-job call did, e.g. {"email":"sent","number":1002}. Read by a replay.';

commit;
