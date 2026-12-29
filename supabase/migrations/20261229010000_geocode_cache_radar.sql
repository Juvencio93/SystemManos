-- Cache persistente de geocodificação de município para o radar de RBs.
-- Revisão Gemini + DeepSeek (28/12/2026): geocodificar só no servidor,
-- com cache, rate limit e minimização (cidade + UF, sem endereço).
-- RLS fechada: nenhuma policy para anon/authenticated; só service_role
-- (a server function) lê e escreve.
create table if not exists public.geocode_cache (
  cache_key text primary key,
  city text not null,
  state text,
  latitude double precision,
  longitude double precision,
  status text not null default 'ok' check (status in ('ok', 'not_found')),
  provider text not null default 'nominatim',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.geocode_cache enable row level security;

revoke all on table public.geocode_cache from anon, authenticated;
grant all on table public.geocode_cache to service_role;
