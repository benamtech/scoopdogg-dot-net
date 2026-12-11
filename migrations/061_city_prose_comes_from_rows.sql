-- Scoop Dogg — the city prose stops naming route days and start times. The real days live in
-- service_areas.service_weekdays and the city page renders them from the row, so a sentence that
-- says "Tuesdays and Fridays" is a route claim that goes stale the moment the row changes. Four of
-- the sixteen active cities already disagree with their own row (Oxnard's row is Tue+Wed, its prose
-- says Tue+Fri). Start-time promises ("within 24 hours", "confirm same day") have the same problem
-- and come out in the same pass. "the same day every week" is a consistency promise, not a start
-- promise, and stays.
--
-- Sentence-level, not word-level: the sentence carrying the claim is removed whole, so the useful
-- local writing around it survives. Three passes because removing a sentence at the start of the
-- string leaves the next one at the start, where it needs a pass of its own to match. The final
-- where-clauses compare the rewritten value with the stored one, so a second run updates nothing.
--
-- rehearse: select coalesce(local_context, '') !~* '\m(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\M' from service_areas where slug = 'oxnard'
-- rehearse: select coalesce(faqs->1->>'a', '') !~* '\m(tuesday|friday)s?\M' from service_areas where slug = 'oxnard'
-- rehearse: select coalesce(local_context, '') !~* '\m(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\M' from service_areas where slug = 'ventura'
-- rehearse: select coalesce(faqs->1->>'a', '') !~* '\m(tuesday|thursday)s?\M' from service_areas where slug = 'ventura'
-- rehearse: select coalesce(faqs->1->>'a', '') like '%same day every week%' from service_areas where slug = 'ventura'

begin;

-- local_context: drop the sentence, collapse the whitespace a removal leaves behind.
with stripped as (
  select slug,
         nullif(btrim(regexp_replace(
           regexp_replace(
             regexp_replace(
               regexp_replace(local_context, '(^|[.!?][[:space:]]+)[^.!?]*\m((sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?|within ([0-9]+|a few|a couple( of)?) (business )?(hours?|hrs?|days?|weeks?)|within the week|a couple( of)? (hours?|days?|weeks?)|start(s|ed|ing)? (in|within)|confirm(s|ed|ing)? (your schedule )?(the )?same day)\M[^.!?]*[.!?]', '\1', 'gi'),
               '(^|[.!?][[:space:]]+)[^.!?]*\m((sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?|within ([0-9]+|a few|a couple( of)?) (business )?(hours?|hrs?|days?|weeks?)|within the week|a couple( of)? (hours?|days?|weeks?)|start(s|ed|ing)? (in|within)|confirm(s|ed|ing)? (your schedule )?(the )?same day)\M[^.!?]*[.!?]', '\1', 'gi'),
             '(^|[.!?][[:space:]]+)[^.!?]*\m((sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?|within ([0-9]+|a few|a couple( of)?) (business )?(hours?|hrs?|days?|weeks?)|within the week|a couple( of)? (hours?|days?|weeks?)|start(s|ed|ing)? (in|within)|confirm(s|ed|ing)? (your schedule )?(the )?same day)\M[^.!?]*[.!?]', '\1', 'gi'),
           '[[:space:]]+', ' ', 'g')), '') as lc
    from service_areas
   where status = 'active'
)
update service_areas s
   set local_context = x.lc
  from stripped x
 where s.slug = x.slug
   and s.local_context is distinct from x.lc;

-- faqs: the same strip on each answer, q and order preserved. An answer that was prose and became
-- empty gets the consistency sentence back, so a page never renders a blank FAQ answer.
with rewritten as (
  select s.slug,
         coalesce((
           select jsonb_agg(
                    case
                      when e.obj ? 'a' then e.obj || jsonb_build_object('a',
                        case
                          when btrim(coalesce(x.a, '')) = '' and btrim(coalesce(e.obj->>'a', '')) <> ''
                            then 'We confirm your schedule when you book, and your day stays the same every week.'
                          else x.a
                        end)
                      else e.obj
                    end
                    order by e.ord)
             from jsonb_array_elements(s.faqs) with ordinality as e(obj, ord)
            cross join lateral (
              select btrim(regexp_replace(
                       regexp_replace(
                         regexp_replace(
                           regexp_replace(e.obj->>'a', '(^|[.!?][[:space:]]+)[^.!?]*\m((sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?|within ([0-9]+|a few|a couple( of)?) (business )?(hours?|hrs?|days?|weeks?)|within the week|a couple( of)? (hours?|days?|weeks?)|start(s|ed|ing)? (in|within)|confirm(s|ed|ing)? (your schedule )?(the )?same day)\M[^.!?]*[.!?]', '\1', 'gi'),
                           '(^|[.!?][[:space:]]+)[^.!?]*\m((sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?|within ([0-9]+|a few|a couple( of)?) (business )?(hours?|hrs?|days?|weeks?)|within the week|a couple( of)? (hours?|days?|weeks?)|start(s|ed|ing)? (in|within)|confirm(s|ed|ing)? (your schedule )?(the )?same day)\M[^.!?]*[.!?]', '\1', 'gi'),
                         '(^|[.!?][[:space:]]+)[^.!?]*\m((sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?|within ([0-9]+|a few|a couple( of)?) (business )?(hours?|hrs?|days?|weeks?)|within the week|a couple( of)? (hours?|days?|weeks?)|start(s|ed|ing)? (in|within)|confirm(s|ed|ing)? (your schedule )?(the )?same day)\M[^.!?]*[.!?]', '\1', 'gi'),
                       '[[:space:]]+', ' ', 'g')) as a
            ) x
         ), '[]'::jsonb) as faqs
    from service_areas s
   where s.status = 'active'
)
update service_areas s
   set faqs = r.faqs
  from rewritten r
 where s.slug = r.slug
   and s.faqs is distinct from r.faqs;

-- Abort rather than ship a page whose prose still disagrees with its row. Names the first city.
do $$
declare
  wd  constant text := '\m(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\M';
  st  constant text := '\m(within ([0-9]+|a few|a couple( of)?) (business )?(hours?|hrs?|days?|weeks?)|within the week|a couple( of)? (hours?|days?|weeks?)|start(s|ed|ing)? (in|within)|confirm(s|ed|ing)? (your schedule )?(the )?same day)\M';
  bad_slug text;
begin
  select s.slug into bad_slug
    from service_areas s
   where s.status = 'active'
     and (
       coalesce(s.local_context, '') ~* wd
       or coalesce(s.local_context, '') ~* st
       or exists (
         select 1 from jsonb_array_elements(s.faqs) f
          where coalesce(f->>'a', '') ~* wd or coalesce(f->>'a', '') ~* st
       )
     )
   order by s.slug
   limit 1;

  if bad_slug is not null then
    raise exception 'city % still names a weekday or promises a start time in its prose', bad_slug;
  end if;
end $$;

commit;
