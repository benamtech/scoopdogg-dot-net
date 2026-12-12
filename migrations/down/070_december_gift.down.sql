-- Reverts 070. Removes only the three gift keys, so a later edit to another setting cannot be
-- undone by reverting this one. Any gift subscription already sold keeps its own frozen price and
-- its booking_answers.gift — the rows are money records and are not this migration's to delete.
begin;
delete from settings where key in ('gift.enabled','gift.ends_on','gift.note');
delete from _migrations where name = '070_december_gift.sql';
commit;
