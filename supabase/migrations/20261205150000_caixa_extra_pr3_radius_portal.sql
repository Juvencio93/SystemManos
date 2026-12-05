-- Caixa Extra v1 — RADIUS + portal pago (PR 3).
--
-- Base: ARQUITETURA.md §4.5 (grant_kind), §6.2 (decisão RADIUS), §8.4
-- (backoff/circuit breaker) e §14 trava 3 (resgate por filial).
--
-- 100% IDEMPOTENTE: pode rodar direto no SQL Editor quantas vezes for
-- preciso — ADD COLUMN IF NOT EXISTS, CREATE TABLE IF NOT EXISTS,
-- DROP POLICY / DROP TRIGGER IF EXISTS antes de criar.
-- NÃO APLICAR em produção nesta PR — o arquivo segue na PR para o Gabriel
-- aplicar junto com o merge, como a fundação da PR 1 e o motor da PR 2.
-- Sem esta migration:
--   - o RADIUS não distingue grants de cortesia/pago de grants de lead
--     (`grant_kind` ausente → a decisão paga não acontece e o portal pago
--     não libera nada);
--   - o bloqueio de resgate por filial (trava 3) não persiste — o resgate
--     responde 503 até a migration existir.
--
-- O que nasce aqui:
--   hotspot_access_grants.grant_kind ('lead' | 'pix_grace' | 'pix_paid')
--   wifi_pix_redeem_blocks (bloqueio de resgate por filial, 15 min)

-- ---------------------------------------------------------------------------
-- hotspot_access_grants.grant_kind — §4.5
-- A cortesia reutiliza hotspot_access_grants com dois marcadores: o
-- pending_checkin JSON {"kind":"pix_grace"|"pix_paid","pass_id":...} e esta
-- coluna explícita, indexável e legível em auditoria. O FreeRADIUS só
-- conhece hotspot_access_grants — sem esta coluna, authorizeHotspotAccess
-- não distingue um grant pago de um grant de captura.
-- O CHECK de expiração (expires_at <= created_at + 15 min) NÃO muda: o
-- grant pago usa o mesmo TTL de credencial de 10 min do fluxo gratuito e
-- é reemitido a cada login/renovação (a sessão continua até o
-- Session-Timeout fatiado em 2 h; a credencial só vale para o login).
-- ---------------------------------------------------------------------------
alter table public.hotspot_access_grants
  add column if not exists grant_kind text not null default 'lead'
  check (grant_kind in ('lead', 'pix_grace', 'pix_paid'));

create index if not exists hotspot_access_grants_kind_mac_idx
  on public.hotspot_access_grants (grant_kind, mac_address)
  where revoked_at is null;

comment on column public.hotspot_access_grants.grant_kind is
  'Caixa Extra v1 (PR 3): lead = captura gratuita; pix_grace = cortesia de 5 min (ou 2 min em backoff); pix_paid = passe pago. O pass_id vive em pending_checkin.';

-- ---------------------------------------------------------------------------
-- wifi_pix_redeem_blocks — trava 3, §8.6
-- Rate-limit por filial do resgate: acima de 30 tentativas falhas em
-- 10 min, o resgate da filial é bloqueado por 15 min. O contador de
-- falhas vive no balde `pix_redeem_branch_failures:<branchId>` da RPC
-- consume_portal_checkin_rate_limit; esta tabela guarda só o bloqueio
-- (uma linha por filial bloqueada, apagada na próxima falha fora do
-- bloqueio ou quando o bloqueio expira — a leitura ignora linhas
-- expiradas, então nenhuma limpeza é obrigatória).
-- ---------------------------------------------------------------------------
create table if not exists public.wifi_pix_redeem_blocks (
  branch_id uuid primary key references public.branches (id) on delete cascade,
  blocked_until timestamptz not null,
  failed_attempts integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists wifi_pix_redeem_blocks_set_updated_at on public.wifi_pix_redeem_blocks;
create trigger wifi_pix_redeem_blocks_set_updated_at
  before update on public.wifi_pix_redeem_blocks
  for each row execute function public.set_updated_at();

alter table public.wifi_pix_redeem_blocks enable row level security;

revoke all on table public.wifi_pix_redeem_blocks from anon, authenticated;
grant all on table public.wifi_pix_redeem_blocks to service_role;

drop policy if exists service_role_all on public.wifi_pix_redeem_blocks;
create policy service_role_all on public.wifi_pix_redeem_blocks
  for all to service_role using (true) with check (true);
