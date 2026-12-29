-- 零号防线 · 账号 / 云存档表（Supabase SQL Editor 里执行一次）
create table if not exists public.game_accounts (
  username text primary key,
  password_hash text not null,
  password_salt text not null,
  profile jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 只允许 Render 服务端用 service_role key 访问；不要给 anon 开 policy
alter table public.game_accounts enable row level security;
