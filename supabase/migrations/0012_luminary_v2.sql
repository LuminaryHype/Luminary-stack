-- V2 (HyperEVM): PoolV2H's logs, indexed by the server's cron job (HyperEVM's public RPC serves 1,000 blocks a query,
-- so browsers sync from here instead of the chain), and the association sets posted to V2's screening gate.
create table if not exists lum_v2_logs (
  id bigserial primary key,
  block bigint not null,
  log_index int not null,
  tx text not null,
  topics jsonb not null,
  data text not null,
  unique (tx, log_index)
);
alter table lum_v2_logs enable row level security;

create table if not exists lum_v2_associations (
  root text primary key,
  labels jsonb not null,
  created_at timestamptz not null default now()
);
alter table lum_v2_associations enable row level security;

-- logs arrive in chain order, a chunk at a time; a re-sent chunk adds nothing
create or replace function lum_v2_put_logs(p_logs jsonb) returns void
language sql set search_path = public as $$
  insert into lum_v2_logs (block, log_index, tx, topics, data)
  select (l->>'block')::bigint, (l->>'logIndex')::int, l->>'tx', l->'topics', l->>'data'
  from jsonb_array_elements(p_logs) with ordinality as e(l, n)
  order by (l->>'block')::bigint, (l->>'logIndex')::int
  on conflict (tx, log_index) do nothing
$$;

create or replace function lum_v2_logs_after(p_id bigint, p_limit int) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'block', block, 'logIndex', log_index, 'tx', tx, 'topics', topics, 'data', data) order by id), '[]'::jsonb)
  from (select * from lum_v2_logs where id > p_id order by id limit least(greatest(p_limit, 1), 5000)) x
$$;

create or replace function lum_v2_put_association(p_root text, p_labels jsonb) returns void
language sql set search_path = public as $$
  insert into lum_v2_associations (root, labels) values (p_root, p_labels) on conflict (root) do nothing
$$;

create or replace function lum_v2_recent_associations(p_limit int) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('root', root, 'labels', labels) order by created_at desc), '[]'::jsonb)
  from (select * from lum_v2_associations order by created_at desc limit least(greatest(p_limit, 1), 32)) x
$$;

revoke all on function lum_v2_put_logs(jsonb), lum_v2_logs_after(bigint, int), lum_v2_put_association(text, jsonb), lum_v2_recent_associations(int)
from public, anon, authenticated;
grant execute on function lum_v2_put_logs(jsonb), lum_v2_logs_after(bigint, int), lum_v2_put_association(text, jsonb), lum_v2_recent_associations(int)
to service_role;
