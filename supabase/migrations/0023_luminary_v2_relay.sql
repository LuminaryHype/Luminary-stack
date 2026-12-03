-- V2 relayer: Luminary sends users' V2 transactions (private transfers and withdrawals, orders, order reclaims) from its
-- own wallet and pays their gas, so a user's wallet appears on chain only when it deposits. One row per relayed call,
-- keyed by the hash of its calldata: the same call is never sent twice, and the rows count against a daily budget.
create table if not exists lum_v2_relays (
  hash text primary key,
  kind text not null,
  status text not null default 'sending', -- sending, mined, reverted
  tx text,
  created_at timestamptz not null default now()
);
create index if not exists lum_v2_relays_created on lum_v2_relays (created_at);
alter table lum_v2_relays enable row level security;

-- claims a call for sending: {claimed: true}, or {claimed: false, tx} when it was already sent (or is being sent), or an
-- error when the day's budget (p_daily calls, reverted ones not counted) is used
create or replace function lum_v2_relay_claim(p_hash text, p_kind text, p_daily int) returns jsonb
language plpgsql set search_path = public as $$
declare r lum_v2_relays;
begin
  perform pg_advisory_xact_lock(hashtext('lum_v2_relays'));
  select * into r from lum_v2_relays where hash = p_hash;
  if found then return jsonb_build_object('claimed', false, 'tx', r.tx, 'status', r.status); end if;
  if (select count(*) from lum_v2_relays where status <> 'reverted' and created_at > now() - interval '1 day') >= p_daily then
    raise exception 'the relayer has reached its daily limit: send from your wallet, or try again tomorrow' using errcode = 'P0001';
  end if;
  insert into lum_v2_relays (hash, kind) values (p_hash, p_kind);
  return jsonb_build_object('claimed', true);
end $$;

-- a claimed call that was never sent (refused before sending): frees it for an honest retry
create or replace function lum_v2_relay_release(p_hash text) returns void
language sql set search_path = public as $$
  delete from lum_v2_relays where hash = p_hash and tx is null
$$;

create or replace function lum_v2_relay_set(p_hash text, p_status text, p_tx text) returns void
language sql set search_path = public as $$
  update lum_v2_relays set status = p_status, tx = coalesce(p_tx, tx) where hash = p_hash
$$;

revoke all on function lum_v2_relay_claim(text, text, int), lum_v2_relay_release(text), lum_v2_relay_set(text, text, text) from public, anon, authenticated;
grant execute on function lum_v2_relay_claim(text, text, int), lum_v2_relay_release(text), lum_v2_relay_set(text, text, text) to service_role;
