-- Advisory LUMI votes (src/lib/proposals.ts, /api/votes). One vote per wallet per proposal, changeable until the proposal
-- closes; the weight is the wallet's LUMI at the proposal's snapshot block. Every vote keeps its signed message, so
-- anyone can re-check the tally from the public receipts. Advisory only: the Safe and its timelock make every change.
create table if not exists lum_votes (
  proposal text not null,
  wallet text not null,
  choice text not null,
  weight numeric not null check (weight > 0),
  message text not null,
  signature text not null,
  voted_at timestamptz not null default now(),
  primary key (proposal, wallet)
);
alter table lum_votes enable row level security;

create or replace function lum_vote_put(p_proposal text, p_wallet text, p_choice text, p_weight numeric, p_message text, p_signature text)
returns void language sql set search_path = public as $$
  insert into lum_votes (proposal, wallet, choice, weight, message, signature)
  values (p_proposal, lower(p_wallet), p_choice, p_weight, p_message, p_signature)
  on conflict (proposal, wallet) do update
    set choice = excluded.choice, weight = excluded.weight, message = excluded.message, signature = excluded.signature, voted_at = now()
$$;

-- per choice: total weight (decimal text) and number of wallets
create or replace function lum_vote_tally(p_proposal text)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('choice', choice, 'weight', w::text, 'voters', n) order by choice), '[]'::jsonb)
  from (select choice, sum(weight) as w, count(*) as n from lum_votes where proposal = p_proposal group by choice) t
$$;

-- every vote with its signed message: the public receipts
create or replace function lum_vote_receipts(p_proposal text)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('wallet', wallet, 'choice', choice, 'weight', weight::text, 'message', message,
    'signature', signature, 'votedAt', voted_at) order by voted_at), '[]'::jsonb)
  from lum_votes where proposal = p_proposal
$$;

revoke execute on function lum_vote_put(text, text, text, numeric, text, text), lum_vote_tally(text), lum_vote_receipts(text)
  from public, anon, authenticated;
grant execute on function lum_vote_put(text, text, text, numeric, text, text), lum_vote_tally(text), lum_vote_receipts(text)
  to service_role;
