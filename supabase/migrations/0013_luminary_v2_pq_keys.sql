-- V2 post-quantum addresses carry a 32-byte fingerprint (keccak256) of the account's ML-KEM-768 key; the key itself
-- (1,184 bytes) is kept here so a sender can fetch it. Content-addressed: the app checks every key against the
-- fingerprint, so this table can withhold a key but never swap one.
create table if not exists lum_v2_pq_keys (
  hash text primary key,
  pub text not null,
  created_at timestamptz not null default now()
);
alter table lum_v2_pq_keys enable row level security;

create or replace function lum_v2_put_pq_key(p_hash text, p_pub text) returns void
language sql set search_path = public as $$
  insert into lum_v2_pq_keys (hash, pub) values (p_hash, p_pub) on conflict (hash) do nothing
$$;

create or replace function lum_v2_pq_key(p_hash text) returns text
language sql stable set search_path = public as $$
  select pub from lum_v2_pq_keys where hash = p_hash
$$;

revoke all on function lum_v2_put_pq_key(text, text), lum_v2_pq_key(text) from public, anon, authenticated;
grant execute on function lum_v2_put_pq_key(text, text), lum_v2_pq_key(text) to service_role;
