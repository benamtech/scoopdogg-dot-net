-- Scoop Dogg — one tap on "Charge for a job" is one job, and an out-of-area ZIP is on the record.
--
-- WHAT WAS WRONG (b8-fix F3, F11; b8-fix2 F16).
--   chargeForJob made a new lead every time it was called. On a phone in a yard the first
--   response is lost, the owner taps Send again, and two live links go out — the customer can pay
--   both. The screen now makes a `request_id` when the Send step opens; the unique index below
--   makes a repeat return the first lead (and its quote) instead of making a second.
--   A key alone was not enough: the owner could tap Back, change the price or the wording, and
--   the repeat replayed the first job — the screen said $120 and the customer was asked for $50.
--   `request_fingerprint` is the hash of the normalized form, so the same key with a different
--   form is refused (409 "This form changed; send it again") instead of replayed.
--   `out_of_area` was only in the response, shown after the link had gone. It is a property of
--   the lead, so a typo ZIP or a long drive is on the record.
--   `charge_result` is what the first tap actually did (whether the email went), so the replay
--   answers with the same facts rather than guessing.

-- rehearse: select count(*) = 0 from leads where request_key is not null

begin;

alter table leads add column if not exists request_key text;
alter table leads add column if not exists request_fingerprint text;
alter table leads add column if not exists out_of_area boolean not null default false;
alter table leads add column if not exists charge_result jsonb;

create unique index if not exists leads_request_key_idx on leads (request_key) where request_key is not null;

comment on column leads.request_key is
  'One idempotency key per "Charge for a job" form submit. Unique while not null, so a retried '
  'tap returns the lead it already made.';
comment on column leads.request_fingerprint is
  'sha256 of the normalized form behind request_key (customer, amount/tier, description). A repeat '
  'with the same key and a different fingerprint is a 409, never a replay of the old job.';
comment on column leads.out_of_area is
  'The ZIP was known but not served, or not known at all. The job is still allowed; the lead list '
  'and the charge screen read it.';
comment on column leads.charge_result is
  'What the first charge-for-job call did, e.g. {"email":"sent","number":1002}. Read by a replay.';

commit;
