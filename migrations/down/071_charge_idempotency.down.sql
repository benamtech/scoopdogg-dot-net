-- Reverts 071. The columns are new and nothing before 071 wrote them, so dropping them loses no
-- record: a retried charge made before this migration was a second job anyway.
begin;

drop index if exists leads_request_key_idx;
alter table leads drop column if exists charge_result;
alter table leads drop column if exists out_of_area;
alter table leads drop column if exists request_fingerprint;
alter table leads drop column if exists request_key;

delete from _migrations where name = '071_charge_idempotency.sql';

commit;
