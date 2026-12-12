-- Scoop Dogg — the December gift: three rows that decide whether it exists at all.
--
-- THE GIFT IS NOT A NEW KIND OF THING. It is a `subscriptions` row exactly like a booking —
-- weekly, one package, a start Monday, visits generated from the same code — bought by one
-- person for another person's yard. What makes it a gift is who paid and who receives the
-- visits, and that lives in `booking_answers.gift` on the row itself, not in a new table.
-- Keeping it a subscription is what lets scheduling, the crew's day and the proof photo work
-- without a second path through any of them.
--
-- THE PAGE IS A CAMPAIGN, SO IT HAS AN END DATE IN THE DATABASE. A seasonal page that only
-- ends when somebody remembers to delete it is a page that sells a dead offer next spring.
-- `gift.ends_on` is the date the route starts answering 301 to /pricing, and the check is in
-- the ROUTE rather than in the footer: the footer is cached at the CDN for a year and is only
-- purged when an admin saves, so a footer-only date check would keep linking a dead page for
-- as long as the cache lives. 2027-01-05 is the deadline Ben set — if not one gift has sold by
-- then the idea is done and the URL goes away.
--
-- ALL THREE ARE ROWS, NOT CONSTANTS. Josue can switch the page off in the admin without a
-- deploy, and the lede is his copy, not a string baked into a component.

-- rehearse: select count(*) = 3 from settings where key in ('gift.enabled','gift.ends_on','gift.note')
-- rehearse: select jsonb_typeof(value) = 'boolean' from settings where key = 'gift.enabled'
-- rehearse: select value = 'true'::jsonb from settings where key = 'gift.enabled'
-- rehearse: select value = '"2027-01-05"'::jsonb from settings where key = 'gift.ends_on'
-- rehearse: select length(value #>> '{}') between 20 and 200 from settings where key = 'gift.note'

begin;

-- The kill switch. False and /gift answers 301 to /pricing; the footer and the service pages
-- stop linking it in the same render.
insert into settings (key, value, updated_by) values
  ('gift.enabled', 'true'::jsonb, 'migration:070')
on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now();

-- The last day the page exists. Compared as a date in the route, so no timezone arithmetic
-- decides whether a customer on the 5th sees a live page.
insert into settings (key, value, updated_by) values
  ('gift.ends_on', '"2027-01-05"'::jsonb, 'migration:070')
on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now();

-- The page's short lede, in Josue's voice. Short enough to sit under the heading and say what
-- is being bought: one month, four visits, somebody else's yard.
insert into settings (key, value, updated_by) values
  ('gift.note', '"A month of weekly poop scooping, paid once, for someone else''s yard."'::jsonb, 'migration:070')
on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now();

commit;
