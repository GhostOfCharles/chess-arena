-- ============================================================================
-- Chess Bot Arena — Read-Only Supabase Schema Reference
-- Shared with the main portfolio Supabase project. Do NOT re-run destructively.
-- ============================================================================

-- 1. Storage Buckets for ONNX Chess Bot Models
insert into storage.buckets (id, name, public)
values ('chess-assets', 'chess-assets', true)
on conflict (id) do nothing;

drop policy if exists "Public read chess assets" on storage.objects;
create policy "Public read chess assets"
  on storage.objects for select
  using (bucket_id = 'chess-assets');

insert into storage.buckets (id, name, public)
values ('chess-scholar', 'chess-scholar', true)
on conflict (id) do nothing;

drop policy if exists "Public read chess scholar" on storage.objects;
create policy "Public read chess scholar"
  on storage.objects for select
  using (bucket_id = 'chess-scholar');

insert into storage.buckets (id, name, public)
values ('chess-trickster', 'chess-trickster', true)
on conflict (id) do nothing;

drop policy if exists "Public read chess trickster" on storage.objects;
create policy "Public read chess trickster"
  on storage.objects for select
  using (bucket_id = 'chess-trickster');

-- 2. Chess Games Table
create table if not exists public.chess_games (
  id uuid primary key default gen_random_uuid(),
  session_id text not null unique,
  bot_id text not null,
  player_color text not null check (player_color in ('w', 'b')),
  player_name text,
  player_ip text,
  status text not null default 'in_progress' check (status in ('in_progress', 'completed', 'abandoned')),
  result text,
  termination text,
  pgn text not null default '',
  moves jsonb not null default '[]'::jsonb,
  move_count integer not null default 0,
  final_fen text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists chess_games_created_at_idx on public.chess_games (created_at desc);
create index if not exists chess_games_bot_id_idx on public.chess_games (bot_id);

alter table public.chess_games enable row level security;

drop policy if exists "Public insert access for chess games" on public.chess_games;
create policy "Public insert access for chess games"
  on public.chess_games for insert
  with check (
    char_length(trim(session_id)) > 0
    and char_length(trim(bot_id)) > 0
  );

drop policy if exists "Public update access for chess games" on public.chess_games;
create policy "Public update access for chess games"
  on public.chess_games for update
  using (true)
  with check (
    char_length(trim(session_id)) > 0
    and char_length(trim(bot_id)) > 0
  );

grant insert, update on public.chess_games to anon, authenticated;

-- 3. Bot W/D/L Aggregation RPC
create or replace function public.get_chess_bot_records()
returns table (
  bot_id text,
  wins bigint,
  draws bigint,
  losses bigint
)
language sql
security definer
set search_path = public
as $$
  select
    g.bot_id,
    count(*) filter (
      where (g.player_color = 'w' and g.result = '0-1')
         or (g.player_color = 'b' and g.result = '1-0')
    ) as wins,
    count(*) filter (where g.result = '1/2-1/2') as draws,
    count(*) filter (
      where (g.player_color = 'w' and g.result = '1-0')
         or (g.player_color = 'b' and g.result = '0-1')
    ) as losses
  from public.chess_games g
  where g.status = 'completed'
  group by g.bot_id;
$$;

grant execute on function public.get_chess_bot_records() to anon, authenticated;
