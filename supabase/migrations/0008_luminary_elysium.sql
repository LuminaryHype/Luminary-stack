-- Luminary moves to Elysium mainnet (chain 99901) with crypto markets that trade every day. Re-runnable.
--   1. The chain mirror and every operator cache built from it are cleared once, when the recorded chain is not
--      Elysium: events, leaves, openings, auctions, prints and marks of the old chain mean nothing on the new one,
--      and the indexer starts again from the new deployment's block. The worker run log is kept.
--   2. The NYSE calendar and corporate actions go: crypto markets have no holidays or Ex-Dates.
--   3. A market token's kind is 'asset' (it was 'stock').

create table if not exists lum_chain (
  id boolean primary key default true check (id),
  chain_id bigint not null
);
alter table lum_chain enable row level security;

drop function if exists lum_calendar_between(date, date);
drop function if exists lum_calendar_put(jsonb);
drop function if exists lum_corporate_action_put(text, date, text, text);
drop function if exists lum_corporate_action_delete(bigint);
drop table if exists lum_corporate_actions;
drop table if exists lum_market_calendar;

alter table lum_assets drop constraint if exists lum_assets_kind_check;

do $$
begin
  if not exists (select 1 from lum_chain where chain_id = 99901) then
    truncate lum_chain_cursor, lum_pool_events, lum_pool_leaf, lum_pool_openings, lum_pool_state, lum_pool_associations,
      lum_pool_fee_notes, lum_operator_sends, lum_relays, lum_pool_partials, lum_rfq_messages, lum_prints, lum_auctions,
      lum_assets, lum_price_marks, lum_nav_marks restart identity cascade;
    insert into lum_chain (id, chain_id) values (true, 99901) on conflict (id) do update set chain_id = excluded.chain_id;
  end if;
end $$;

update lum_assets set kind = 'asset' where kind = 'stock';
alter table lum_assets add constraint lum_assets_kind_check check (kind in ('asset', 'quote'));
