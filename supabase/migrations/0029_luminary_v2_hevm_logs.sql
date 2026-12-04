-- V2 perps (HyperEVM): the logs of the perps contracts, indexed by the hevm-index cron job. HyperEVM's public RPC
-- serves 1,000 blocks an eth_getLogs and throttles log reads hard, so the keepers and browsers read logs from here
-- (src/shielded/v2/hyperevm.ts, PacedProvider) and ask the RPC only for the few blocks the index has not reached.
-- Every log is public on chain already. Access: service role only, through these functions.
create table if not exists lum_v2_hevm_logs (
  block bigint not null,
  log_index int not null,
  address text not null, -- lowercase
  block_hash text not null,
  tx text not null,
  tx_index int not null,
  topics jsonb not null,
  data text not null,
  primary key (block, log_index)
);
create index if not exists lum_v2_hevm_logs_address on lum_v2_hevm_logs (address, block);
alter table lum_v2_hevm_logs enable row level security;

-- one range of logs and the cursor that covers it, together; a re-sent range adds nothing, the cursor never moves back
create or replace function lum_v2_hevm_put(p_cursor text, p_to bigint, p_logs jsonb) returns void
language plpgsql set search_path = public as $$
begin
  insert into lum_v2_hevm_logs (block, log_index, address, block_hash, tx, tx_index, topics, data)
  select (l->>'block')::bigint, (l->>'logIndex')::int, lower(l->>'address'), l->>'blockHash', l->>'tx',
         (l->>'txIndex')::int, l->'topics', l->>'data'
  from jsonb_array_elements(p_logs) l
  on conflict (block, log_index) do nothing;
  perform lum_set_cursor(p_cursor, p_to);
end
$$;

-- the logs of `p_addresses` (lowercase) in [p_from, p_to], in chain order, at most p_limit
create or replace function lum_v2_hevm_logs(p_addresses text[], p_from bigint, p_to bigint, p_limit int) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('block', block, 'logIndex', log_index, 'address', address,
    'blockHash', block_hash, 'tx', tx, 'txIndex', tx_index, 'topics', topics, 'data', data) order by block, log_index), '[]'::jsonb)
  from (select * from lum_v2_hevm_logs where address = any(p_addresses) and block between p_from and p_to
        order by block, log_index limit least(greatest(p_limit, 1), 10001)) x
$$;

revoke all on function lum_v2_hevm_put(text, bigint, jsonb), lum_v2_hevm_logs(text[], bigint, bigint, int) from public, anon, authenticated;
grant execute on function lum_v2_hevm_put(text, bigint, jsonb), lum_v2_hevm_logs(text[], bigint, bigint, int) to service_role;
