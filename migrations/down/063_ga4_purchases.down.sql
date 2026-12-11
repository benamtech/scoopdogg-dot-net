-- Reverts 063. The rows are a measurement of payments Stripe already holds, so dropping them
-- loses no money record; the next webhook retry would send them again.
begin;
drop table if exists ga4_purchases;
delete from _migrations where name = '063_ga4_purchases.sql';
commit;
