-- Caixa Extra v1 — fundação (PR 1): tabelas de recebimento PIX por filial,
-- planos e passes pagos, charges (1 linha por cobrança), log de webhooks e a
-- baixa idempotente do passe (RPC settle_pix_pass).
--
-- Base: ARQUITETURA.md seções 4.1–4.6 e 8.3 (debate com o Gemini, 05/12/2026).
-- O comprador NÃO vira lead: passes pagos vivem em tabelas próprias e nunca
-- em `leads`, `visitors` ou `hotspot_access_grants` de captura.
--
-- 100% IDEMPOTENTE: pode rodar direto no SQL Editor quantas vezes for
-- preciso — CREATE TABLE IF NOT EXISTS, CREATE INDEX IF NOT EXISTS,
-- DROP POLICY / DROP TRIGGER IF EXISTS antes de criar, CREATE OR REPLACE
-- FUNCTION para as RPCs. Rerodar não duplica nada nem derruba dados.
--
-- Acesso: SÓ service_role (o painel passa por supabaseAdmin nas server
-- functions). Não há políticas para authenticated/anon — o portal pago
-- usará endpoints próprios (PR 2), nunca o client do Supabase.
--
-- O que nasce aqui:
--   branch_pix_configs      (1 linha por filial: PSP, token cifrado, chave PIX,
--                            modo manual, horário automático, travas de cortesia)
--   wifi_paid_plans         (planos por filial: tempo, preço, banda opcional)
--   wifi_paid_passes        (a tabela central: 1 linha por QR/cobrança PIX)
--   wifi_paid_charges       (1 linha por cobrança confirmada — o relatório
--                            conta 2 vendas quando um pagamento estende um
--                            passe ativo, em vez de 2 passes concorrentes)
--   wifi_pix_webhook_events (log de entregas dos PSPs, antes de processar)
--   generate_pix_rescue_code() (código de resgate, 8 caracteres Base32)
--   settle_pix_pass()          (baixa idempotente pending -> paid)

-- ---------------------------------------------------------------------------
-- branch_pix_configs — configuração de recebimento por filial (1 por filial)
-- ---------------------------------------------------------------------------
create table if not exists public.branch_pix_configs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id),
  branch_id uuid not null references public.branches (id),
  psp_provider text not null check (psp_provider in ('asaas', 'mercadopago', 'efi')),
  access_token_encrypted text,
  pix_key text,
  pix_key_type text check (pix_key_type in ('cpf', 'cnpj', 'email', 'phone', 'random')),
  pix_key_holder text,
  webhook_id text,
  webhook_url text,
  webhook_token_encrypted text,
  status text not null default 'pending' check (status in ('pending', 'active', 'error', 'disabled')),
  last_validated_at timestamptz,
  last_error text,
  manual_override boolean not null default false,
  grace_backoff_threshold integer not null default 5,
  auto_schedule jsonb,
  grace_circuit_breaker_per_hour integer not null default 25,
  timezone text not null default 'America/Sao_Paulo',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, branch_id)
);

-- ---------------------------------------------------------------------------
-- wifi_paid_plans — planos por filial (tempo, preço, banda opcional)
-- ---------------------------------------------------------------------------
create table if not exists public.wifi_paid_plans (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id),
  branch_id uuid not null references public.branches (id),
  name text not null,
  duration_minutes integer not null check (duration_minutes between 5 and 1440),
  amount_cents integer not null check (amount_cents > 0),
  download_kbps integer,
  upload_kbps integer,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, branch_id, name)
);

-- ---------------------------------------------------------------------------
-- wifi_paid_passes — passes vendidos (a tabela central)
-- ---------------------------------------------------------------------------
create table if not exists public.wifi_paid_passes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id),
  branch_id uuid not null references public.branches (id),
  plan_id uuid references public.wifi_paid_plans (id) on delete set null,
  plan_name text,
  duration_minutes integer,
  download_kbps integer,
  upload_kbps integer,
  amount_cents integer,
  psp_provider text not null check (psp_provider in ('asaas', 'mercadopago', 'efi')),
  psp_payment_id text,
  txid text not null unique,
  last_psp_sync_at timestamptz,
  pix_payload text,
  pix_qr_image text,
  status text not null default 'pending' check (status in ('pending', 'paid', 'expired', 'refunded')),
  mac_address text,
  ip_address inet,
  device_type text,
  rescue_code text unique,
  rescue_code_used_at timestamptz,
  grace_granted_at timestamptz,
  grace_count integer not null default 0,
  paid_at timestamptz,
  expires_at timestamptz,
  qr_expires_at timestamptz,
  refunded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (psp_provider, psp_payment_id)
);

create index if not exists idx_wifi_paid_passes_branch_rescue
  on public.wifi_paid_passes (branch_id, rescue_code);
create index if not exists idx_wifi_paid_passes_branch_status_expires
  on public.wifi_paid_passes (branch_id, status, expires_at);
create index if not exists idx_wifi_paid_passes_mac_created
  on public.wifi_paid_passes (mac_address, created_at);
create index if not exists idx_wifi_paid_passes_status_qr_expires
  on public.wifi_paid_passes (status, qr_expires_at);
create index if not exists idx_wifi_paid_passes_branch_created
  on public.wifi_paid_passes (branch_id, created_at);

-- ---------------------------------------------------------------------------
-- wifi_paid_charges — 1 linha por cobrança confirmada (filha do passe)
-- ---------------------------------------------------------------------------
create table if not exists public.wifi_paid_charges (
  id uuid primary key default gen_random_uuid(),
  pass_id uuid not null references public.wifi_paid_passes (id) on delete cascade,
  psp_payment_id text,
  txid text,
  amount_cents integer not null,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_wifi_paid_charges_pass_id
  on public.wifi_paid_charges (pass_id);

-- ---------------------------------------------------------------------------
-- wifi_pix_webhook_events — log de entregas dos PSPs (auditoria, não fila)
-- ---------------------------------------------------------------------------
create table if not exists public.wifi_pix_webhook_events (
  id uuid primary key default gen_random_uuid(),
  psp_provider text not null,
  branch_id uuid references public.branches (id),
  event_type text,
  psp_payment_id text,
  txid text,
  payload jsonb,
  signature_valid boolean,
  processed_at timestamptz,
  processing_result text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- updated_at automático (padrão do projeto: public.set_updated_at())
-- ---------------------------------------------------------------------------
drop trigger if exists branch_pix_configs_set_updated_at on public.branch_pix_configs;
create trigger branch_pix_configs_set_updated_at
  before update on public.branch_pix_configs
  for each row execute function public.set_updated_at();

drop trigger if exists wifi_paid_plans_set_updated_at on public.wifi_paid_plans;
create trigger wifi_paid_plans_set_updated_at
  before update on public.wifi_paid_plans
  for each row execute function public.set_updated_at();

drop trigger if exists wifi_paid_passes_set_updated_at on public.wifi_paid_passes;
create trigger wifi_paid_passes_set_updated_at
  before update on public.wifi_paid_passes
  for each row execute function public.set_updated_at();

drop trigger if exists wifi_paid_charges_set_updated_at on public.wifi_paid_charges;
create trigger wifi_paid_charges_set_updated_at
  before update on public.wifi_paid_charges
  for each row execute function public.set_updated_at();

drop trigger if exists wifi_pix_webhook_events_set_updated_at on public.wifi_pix_webhook_events;
create trigger wifi_pix_webhook_events_set_updated_at
  before update on public.wifi_pix_webhook_events
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- RLS: só service_role. O painel passa por supabaseAdmin; o portal pago
-- usará endpoints próprios (PR 2). Sem políticas para authenticated/anon.
-- ---------------------------------------------------------------------------
alter table public.branch_pix_configs enable row level security;
alter table public.wifi_paid_plans enable row level security;
alter table public.wifi_paid_passes enable row level security;
alter table public.wifi_paid_charges enable row level security;
alter table public.wifi_pix_webhook_events enable row level security;

revoke all on table public.branch_pix_configs from anon, authenticated;
revoke all on table public.wifi_paid_plans from anon, authenticated;
revoke all on table public.wifi_paid_passes from anon, authenticated;
revoke all on table public.wifi_paid_charges from anon, authenticated;
revoke all on table public.wifi_pix_webhook_events from anon, authenticated;

grant all on table public.branch_pix_configs to service_role;
grant all on table public.wifi_paid_plans to service_role;
grant all on table public.wifi_paid_passes to service_role;
grant all on table public.wifi_paid_charges to service_role;
grant all on table public.wifi_pix_webhook_events to service_role;

drop policy if exists service_role_all on public.branch_pix_configs;
create policy service_role_all on public.branch_pix_configs
  for all to service_role using (true) with check (true);

drop policy if exists service_role_all on public.wifi_paid_plans;
create policy service_role_all on public.wifi_paid_plans
  for all to service_role using (true) with check (true);

drop policy if exists service_role_all on public.wifi_paid_passes;
create policy service_role_all on public.wifi_paid_passes
  for all to service_role using (true) with check (true);

drop policy if exists service_role_all on public.wifi_paid_charges;
create policy service_role_all on public.wifi_paid_charges
  for all to service_role using (true) with check (true);

drop policy if exists service_role_all on public.wifi_pix_webhook_events;
create policy service_role_all on public.wifi_pix_webhook_events
  for all to service_role using (true) with check (true);

-- ---------------------------------------------------------------------------
-- generate_pix_rescue_code() — código de resgate, 8 caracteres Base32 sem
-- ambiguidade (sem 0/O/1/I). Gera até achar um código ainda não usado;
-- desiste com erro após 10 tentativas (colisão é praticamente impossível:
-- 31^8 combinações, e a coluna tem UNIQUE como última defesa).
-- ---------------------------------------------------------------------------
create or replace function public.generate_pix_rescue_code()
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_alphabet text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_code text;
  v_attempts integer := 0;
begin
  loop
    v_code := '';
    for i in 1..8 loop
      v_code := v_code || substr(v_alphabet, (floor(random() * length(v_alphabet)))::integer + 1, 1);
    end loop;
    exit when not exists (
      select 1 from public.wifi_paid_passes where rescue_code = v_code
    );
    v_attempts := v_attempts + 1;
    if v_attempts >= 10 then
      raise exception 'generate_pix_rescue_code: could not generate a unique rescue code';
    end if;
  end loop;
  return v_code;
end;
$$;

revoke all on function public.generate_pix_rescue_code() from public, anon, authenticated;
grant execute on function public.generate_pix_rescue_code() to service_role;

-- ---------------------------------------------------------------------------
-- settle_pix_pass(p_txid, p_psp_payment_id, p_amount_cents, p_paid_at)
-- Baixa idempotente pending -> paid (ARQUITETURA.md 8.3):
--   0. trava a linha do passe com SELECT ... FOR UPDATE (webhook e polling
--      concorrentes se serializam; o claim atômico de 8 s em
--      last_psp_sync_at vive no chamador, antes da consulta à API do PSP);
--   1. status = 'paid'           -> {"result":"duplicate"}, sem mudar nada;
--   2. status = 'expired'/'refunded' -> {"result":"ignored"}, sem mudar nada;
--   3. outro passe 'paid' com o mesmo (psp_provider, psp_payment_id)
--      -> {"result":"duplicate"} (defesa contra replay com txid diferente);
--   4. senão: status='paid', paid_at, expires_at =
--      greatest(expires_at, now()) + duration_minutes (soma de tempo, 4.4),
--      gera o rescue_code se ainda não existir, insere 1 linha em
--      wifi_paid_charges e retorna {"result":"applied","expires_at":...}.
--   txid desconhecido -> {"result":"not_found"}, sem mudar nada.
-- A conferência de valor/status na API oficial do PSP é responsabilidade do
-- chamador (webhook/polling) ANTES de chamar esta RPC — o webhook é só
-- gatilho e nunca dá baixa sozinho (trava 2).
-- ---------------------------------------------------------------------------
create or replace function public.settle_pix_pass(
  p_txid text,
  p_psp_payment_id text,
  p_amount_cents integer,
  p_paid_at timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pass public.wifi_paid_passes%rowtype;
  v_now timestamptz := now();
  v_paid_at timestamptz := coalesce(p_paid_at, now());
  v_expires_at timestamptz;
  v_rescue_code text;
begin
  if p_txid is null or p_txid = '' then
    return jsonb_build_object('result', 'not_found');
  end if;

  select * into v_pass
  from public.wifi_paid_passes
  where txid = p_txid
  for update;

  if not found then
    return jsonb_build_object('result', 'not_found');
  end if;

  if v_pass.status = 'paid' then
    return jsonb_build_object('result', 'duplicate');
  end if;

  if v_pass.status in ('expired', 'refunded') then
    return jsonb_build_object('result', 'ignored');
  end if;

  if p_psp_payment_id is not null and exists (
    select 1
    from public.wifi_paid_passes
    where psp_provider = v_pass.psp_provider
      and psp_payment_id = p_psp_payment_id
      and status = 'paid'
      and id <> v_pass.id
  ) then
    return jsonb_build_object('result', 'duplicate');
  end if;

  v_expires_at := greatest(coalesce(v_pass.expires_at, v_now), v_now)
    + make_interval(mins => coalesce(v_pass.duration_minutes, 0));

  if v_pass.rescue_code is null then
    v_rescue_code := public.generate_pix_rescue_code();
  else
    v_rescue_code := v_pass.rescue_code;
  end if;

  update public.wifi_paid_passes
  set status = 'paid',
      paid_at = v_paid_at,
      expires_at = v_expires_at,
      rescue_code = v_rescue_code,
      psp_payment_id = coalesce(v_pass.psp_payment_id, p_psp_payment_id),
      updated_at = v_now
  where id = v_pass.id;

  insert into public.wifi_paid_charges (pass_id, psp_payment_id, txid, amount_cents, paid_at)
  values (v_pass.id, p_psp_payment_id, p_txid, coalesce(p_amount_cents, v_pass.amount_cents), v_paid_at);

  return jsonb_build_object('result', 'applied', 'expires_at', v_expires_at);
end;
$$;

revoke all on function public.settle_pix_pass(text, text, integer, timestamptz) from public, anon, authenticated;
grant execute on function public.settle_pix_pass(text, text, integer, timestamptz) to service_role;
