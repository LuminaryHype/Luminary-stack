-- Public vote tallies in one aggregate (no full receipt read per page view): per choice voted for, the total weight and
-- wallets, and the part cast by the given team wallets (lowercase; shown apart on /vote).
create or replace function lum_vote_tally_split(p_proposal text, p_team text[])
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('choice', choice, 'weight', w::text, 'voters', n, 'teamWeight', tw::text, 'teamVoters', tn)
    order by choice), '[]'::jsonb)
  from (
    select choice, sum(weight) as w, count(*) as n,
      coalesce(sum(weight) filter (where wallet = any (p_team)), 0) as tw, count(*) filter (where wallet = any (p_team)) as tn
    from lum_votes where proposal = p_proposal group by choice
  ) t
$$;

revoke execute on function lum_vote_tally_split(text, text[]) from public, anon, authenticated;
grant execute on function lum_vote_tally_split(text, text[]) to service_role;
