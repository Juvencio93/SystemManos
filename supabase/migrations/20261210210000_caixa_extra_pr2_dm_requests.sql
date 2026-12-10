-- Caixa Extra PR 2 — outbox do Disconnect-Message (DM).
--
-- O app NÃO fala direto com a RB nem com a VPS: ao dar baixa num passe
-- pago, ele grava aqui um pedido de DM (um por passe+grant) e o poller
-- da VPS (`scripts/manos-dm-poller/`) lê os pendentes a cada 5 s,
-- resolve o IP do túnel da RB e dispara o DM via UDP 3799.
--
-- Por que outbox e não HTTP direto: a VPS não expõe HTTPS com
-- certificado válido (o app não alcançaria o túnel 10.77.0.0/24 e um
-- endpoint HTTP em claro exporia o token); o Supabase já é o canal
-- confiável entre os dois lados, com TLS, auth e esta tabela como
-- trilha de auditoria. Latência típica: baixa → DM em até ~5 s.
--
-- Idempotência: UNIQUE (pass_id, grant_id) — o mesmo pagamento nunca
-- gera dois pedidos, mesmo com webhook + polling + cron concorrendo.
-- O poller marca processing/done/failed; o heartbeat cobre o resto
-- (fallback_sent, via `rb-command.server.ts`).
-- Sem a migração aplicada, o app registra `dm_unavailable` no log e
-- segue sem DM (fail-open: a baixa nunca depende do DM).

create table if not exists public.wifi_pix_dm_requests (
  id uuid primary key default gen_random_uuid(),
  pass_id uuid not null references public.wifi_paid_passes(id) on delete cascade,
  txid text not null,
  grant_id uuid not null references public.hotspot_access_grants(id) on delete cascade,
  device_id uuid references public.hotspot_devices(id) on delete set null,
  router_identity text not null,
  radius_username text not null,
  mac_address text not null,
  framed_ip text,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'done', 'failed', 'fallback_sent', 'expired')),
  attempts integer not null default 0,
  last_error text,
  dm_result text,
  error_cause integer,
  requested_at timestamptz not null default now(),
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists wifi_pix_dm_requests_pass_grant_uidx
  on public.wifi_pix_dm_requests (pass_id, grant_id);

create index if not exists wifi_pix_dm_requests_pending_idx
  on public.wifi_pix_dm_requests (status, requested_at);

alter table public.wifi_pix_dm_requests enable row level security;

revoke all on table public.wifi_pix_dm_requests from anon, authenticated;
grant all on table public.wifi_pix_dm_requests to service_role;

comment on table public.wifi_pix_dm_requests is
  'Caixa Extra PR 2: pedidos de Disconnect-Message (DM) para a VPS derrubar a sessão de cortesia após o pagamento. Um pedido por passe+grant; o poller da VPS consome os pendentes.';
