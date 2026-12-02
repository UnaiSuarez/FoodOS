create table public.foodos_lite_records (
 id uuid primary key,
 user_id uuid not null references auth.users(id) on delete cascade,
 kind text not null check (kind in ('meal','weight','workout','routine','goals')),
 day date not null,
 payload jsonb not null check (jsonb_typeof(payload) = 'object'),
 created_at timestamptz not null default now()
);
create index foodos_lite_owner_day on public.foodos_lite_records(user_id, day);
create unique index foodos_lite_single_goals on public.foodos_lite_records(user_id) where kind = 'goals';
alter table public.foodos_lite_records enable row level security;
grant select, insert, update, delete on public.foodos_lite_records to authenticated;
revoke all on public.foodos_lite_records from anon;
create policy lite_select on public.foodos_lite_records for select to authenticated using ((select auth.uid()) = user_id);
create policy lite_insert on public.foodos_lite_records for insert to authenticated with check ((select auth.uid()) = user_id);
create policy lite_update on public.foodos_lite_records for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy lite_delete on public.foodos_lite_records for delete to authenticated using ((select auth.uid()) = user_id);
