-- Votes only move forward: each keeps the time its message was issued, and a vote replaces the wallet's earlier one only
-- when it was issued later. A signed vote seen in the public receipts can then never be replayed to undo a newer one.
alter table lum_votes add column if not exists issued timestamptz not null default '-infinity';

drop function if exists lum_vote_put(text, text, text, numeric, text, text);
create or replace function lum_vote_put(p_proposal text, p_wallet text, p_choice text, p_weight numeric, p_message text, p_signature text, p_issued timestamptz)
returns boolean language sql set search_path = public as $$
  with put as (
    insert into lum_votes (proposal, wallet, choice, weight, message, signature, issued)
    values (p_proposal, lower(p_wallet), p_choice, p_weight, p_message, p_signature, p_issued)
    on conflict (proposal, wallet) do update
      set choice = excluded.choice, weight = excluded.weight, message = excluded.message, signature = excluded.signature,
          issued = excluded.issued, voted_at = now()
      where lum_votes.issued < excluded.issued
    returning 1
  )
  select exists (select 1 from put)
$$;

revoke execute on function lum_vote_put(text, text, text, numeric, text, text, timestamptz) from public, anon, authenticated;
grant execute on function lum_vote_put(text, text, text, numeric, text, text, timestamptz) to service_role;
