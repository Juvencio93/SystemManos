-- Caixa Extra v1 — Fase 3 da auditoria (itens 14–21).
--
-- APLICAR NO SQL EDITOR DO SUPABASE ANTES DO MERGE da PR da Fase 3
-- (padrão da Fase 1): as mudanças são aditivas, mas o código novo lê e
-- grava a coluna ip_address — sem ela, o bloqueio de resgate falha
-- aberto (o resgate segue funcionando, só não bloqueia).
--
-- Item 15 (M3): bloqueio de resgate por (filial + IP) em vez da filial
-- inteira + código de resgate com CSPRNG (gen_random_bytes).
-- ---------------------------------------------------------------------------

create extension if not exists pgcrypto;

-- Bloqueio por (filial + IP): a PK antiga era só branch_id (um bloqueio
-- por filial — 30 erros de um estranho travavam o resgate de todos os
-- clientes). Linhas antigas (nenhuma em produção até aqui) ganham
-- ip_address='unknown'.
alter table public.wifi_pix_redeem_blocks
  add column if not exists ip_address text not null default 'unknown';

alter table public.wifi_pix_redeem_blocks
  drop constraint if exists wifi_pix_redeem_blocks_pkey;
alter table public.wifi_pix_redeem_blocks
  add constraint wifi_pix_redeem_blocks_pkey primary key (branch_id, ip_address);

-- generate_pix_rescue_code() — código de resgate, 8 caracteres Base32 sem
-- ambiguidade (sem 0/O/1/I). Antes usava random() do Postgres (não é
-- CSPRNG); agora usa gen_random_bytes() com rejeição de bytes >= 248
-- (31*8) para não viciar o módulo. O resto é igual: gera até achar um
-- código ainda não usado; desiste com erro após 10 tentativas.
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
  v_byte integer;
begin
  loop
    v_code := '';
    for i in 1..8 loop
      loop
        v_byte := get_byte(gen_random_bytes(1), 0);
        exit when v_byte < 248;
      end loop;
      v_code := v_code || substr(v_alphabet, (v_byte % 31) + 1, 1);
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

-- Item 16 (M4): refund_pix_pass passa a revogar os grants pix_paid do
-- passe. Antes só mudava o status — a sessão RADIUS em curso sobrevivia
-- até o fim da fatia de Session-Timeout (máx. 2 h). Com a revogação, a
-- sessão cai no próximo re-auth; sem CoA, o fim da fatia continua sendo
-- o teto. A revogação espelha revokePixGrantsForPass (pix-grant.server):
-- grant_kind = 'pix_paid' e pending_checkin.pass_id = id do passe.
-- ---------------------------------------------------------------------------
create or replace function public.refund_pix_pass(
  p_psp_payment_id text,
  p_psp_provider text,
  p_refunded_at timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pass public.wifi_paid_passes%rowtype;
  v_refunded_at timestamptz := coalesce(p_refunded_at, now());
begin
  if p_psp_payment_id is null or p_psp_payment_id = ''
    or p_psp_provider is null or p_psp_provider = '' then
    return jsonb_build_object('result', 'not_found');
  end if;

  select * into v_pass
  from public.wifi_paid_passes
  where psp_provider = p_psp_provider
    and psp_payment_id = p_psp_payment_id
  for update;

  if not found then
    return jsonb_build_object('result', 'not_found');
  end if;

  if v_pass.status = 'refunded' then
    return jsonb_build_object('result', 'duplicate');
  end if;

  if v_pass.status = 'expired' then
    return jsonb_build_object('result', 'ignored');
  end if;

  update public.wifi_paid_passes
  set status = 'refunded',
      refunded_at = v_refunded_at,
      updated_at = now()
  where id = v_pass.id;

  update public.hotspot_access_grants
  set revoked_at = now()
  where (pending_checkin ->> 'pass_id') = v_pass.id::text
    and grant_kind = 'pix_paid'
    and revoked_at is null;

  return jsonb_build_object('result', 'applied');
end;
$$;

revoke all on function public.refund_pix_pass(text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.refund_pix_pass(text, text, timestamptz) to service_role;

-- Item 17 (M7 + M12): claim de 8 s → 30 s e coluna settled_by.
-- M7: o claim de 8 s é menor que o timeout de 30 s dos adapters — uma
-- consulta lenta ao PSP deixava um segundo chamador ganhar o claim e
-- consultar de novo (só queimava rate-limit; a baixa segue idempotente).
-- M12: wifi_paid_passes não registrava POR QUAL CAMINHO a baixa veio
-- (polling/webhook/cron/reconexão/manual) — investigar "paguei e não
-- liberou" exigia cruzar log da Vercel + tabela + painel do PSP.
-- ---------------------------------------------------------------------------
alter table public.wifi_paid_passes
  add column if not exists settled_by text;

create or replace function public.claim_pix_pass_psp_sync(p_txid text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_claimed boolean := false;
begin
  if p_txid is null or p_txid = '' then
    return false;
  end if;

  update public.wifi_paid_passes
  set last_psp_sync_at = now()
  where txid = p_txid
    and (last_psp_sync_at is null
      or last_psp_sync_at < now() - interval '30 seconds');

  v_claimed := found;
  return v_claimed;
end;
$$;

revoke all on function public.claim_pix_pass_psp_sync(text) from public, anon, authenticated;
grant execute on function public.claim_pix_pass_psp_sync(text) to service_role;

-- settle_pix_pass ganha o 5º parâmetro p_settled_by (default null):
-- 'polling' | 'webhook' | 'cron' | 'reconnect' | 'manual'. A baixa
-- manual por SQL continua igual (sem o parâmetro, fica null).
create or replace function public.settle_pix_pass(
  p_txid text,
  p_psp_payment_id text,
  p_amount_cents integer,
  p_paid_at timestamptz default now(),
  p_settled_by text default null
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

  -- Defesa em profundidade (Fase 3, item 18 — B4): a RPC não confia no
  -- valor do chamador — confere contra o valor do passe antes de dar
  -- baixa. O app já verifica na API do PSP; isto é a última trava para
  -- quem chamar a RPC direto.
  if p_amount_cents is not null and v_pass.amount_cents is not null
    and p_amount_cents <> v_pass.amount_cents then
    return jsonb_build_object('result', 'ignored');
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
      settled_by = coalesce(p_settled_by, v_pass.settled_by),
      updated_at = v_now
  where id = v_pass.id;

  insert into public.wifi_paid_charges (pass_id, psp_payment_id, txid, amount_cents, paid_at)
  values (v_pass.id, p_psp_payment_id, p_txid, coalesce(p_amount_cents, v_pass.amount_cents), v_paid_at);

  return jsonb_build_object('result', 'applied', 'expires_at', v_expires_at);
end;
$$;

revoke all on function public.settle_pix_pass(text, text, integer, timestamptz, text) from public, anon, authenticated;
grant execute on function public.settle_pix_pass(text, text, integer, timestamptz, text) to service_role;

-- A assinatura antiga (4 args) tem que sair: com os defaults, uma
-- chamada com 4 args casaria as duas e o Postgres daria "function is
-- not unique". A nova cobre os 4 args antigos pelos defaults.
drop function if exists public.settle_pix_pass(text, text, integer, timestamptz);

-- ---------------------------------------------------------------------------
-- Fase 3, item 18 (M9): fechar o drift de migrations do Caixa Extra
--
-- A auditoria encontrou `supabase_migrations.schema_migrations` sem nenhum
-- registro >= 20261111: as migrations do Caixa Extra foram aplicadas à mão
-- no SQL Editor (fluxo do projeto) e nunca registradas, então um
-- `supabase db push`/`diff` futuro não enxerga o estado real. Este bloco
-- registra as versões do Caixa Extra já aplicadas (idempotente — roda
-- junto com esta migration). Escopo: SÓ o Caixa Extra; as outras versões
-- >= 20261111 (storage sweep, whatsapp, unifi, reseller billing) seguem
-- sem registro — cada frente registra a sua na própria migration.
-- Nota: dois arquivos locais dividem a versão 20261205150000
-- (lynxpix_provider e pr3_radius_portal) — só cabe UMA linha por versão
-- no registro; a versão é o que o `db push` confere, o nome é só
-- informativo.
-- ---------------------------------------------------------------------------
insert into supabase_migrations.schema_migrations (version, name) values
  ('20261204220000', 'campaign_coupon'),
  ('20261205120000', 'caixa_extra_foundation'),
  ('20261205130000', 'caixa_extra_psp_provider_nullable'),
  ('20261205140000', 'caixa_extra_pr2_motor_pix'),
  ('20261205150000', 'caixa_extra_pr3_radius_portal'),
  ('20261206110000', 'caixa_extra_fase1'),
  ('20261206130000', 'caixa_extra_fase3')
on conflict (version) do nothing;

-- Colunas EFI (PR #255, preview): existem em produção, aplicadas à mão,
-- sem migration no repo. Este bloco versiona a EXISTÊNCIA delas
-- (idempotente); completar o adapter EFI, o webhook e os testes continua
-- sendo o item 21 — nada aqui liga a EFI em produção.
alter table public.branch_pix_configs
  add column if not exists efi_client_id_encrypted text,
  add column if not exists efi_client_secret_encrypted text,
  add column if not exists certificate_encrypted text,
  add column if not exists certificate_password_encrypted text,
  add column if not exists certificate_expires_at timestamptz,
  add column if not exists efi_sandbox boolean not null default false;
