-- Caixa Extra v1 — motor PIX (PR 2): claim atômico de 8 s e baixa de estorno.
--
-- Base: ARQUITETURA.md §8.3 (trava 2) e §3.1 (paid -> refunded).
-- A baixa pending -> paid continua na RPC `settle_pix_pass` (PR 1).
--
-- 100% IDEMPOTENTE: CREATE OR REPLACE FUNCTION, pode rodar no SQL Editor
-- quantas vezes for preciso. NÃO APLICAR em produção nesta PR — o arquivo
-- segue na PR para o Gabriel aplicar junto com o merge, como a fundação
-- da PR 1. Sem esta migration, o motor responde que a confirmação está
-- indisponível (o claim falha e o polling/webhook não dão baixa).
--
-- O que nasce aqui:
--   claim_pix_pass_psp_sync(p_txid)  (claim atômico last_psp_sync_at, 8 s)
--   refund_pix_pass(p_psp_payment_id, p_psp_provider) (paid/pending -> refunded)

-- ---------------------------------------------------------------------------
-- claim_pix_pass_psp_sync(p_txid) — trava 2, passo 0
-- Seta last_psp_sync_at = now() SÓ se o último claim tem mais de 8 s (ou
-- nunca houve). Devolve true para quem ganhou o claim — só ele consulta a
-- API do PSP. Webhook e polling concorrentes se serializam aqui.
-- ---------------------------------------------------------------------------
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
      or last_psp_sync_at < now() - interval '8 seconds');

  v_claimed := found;
  return v_claimed;
end;
$$;

revoke all on function public.claim_pix_pass_psp_sync(text) from public, anon, authenticated;
grant execute on function public.claim_pix_pass_psp_sync(text) to service_role;

-- ---------------------------------------------------------------------------
-- refund_pix_pass(p_psp_payment_id, p_psp_provider, p_refunded_at)
-- Estorno idempotente (ARQUITETURA.md §3.1 e §10):
--   pago/pendente com o (provider, payment_id) -> status='refunded',
--     refunded_at, {"result":"applied"};
--   já 'refunded'                  -> {"result":"duplicate"}, sem mudar nada;
--   'expired'                      -> {"result":"ignored"}, sem mudar nada;
--   pagamento desconhecido         -> {"result":"not_found"}.
-- A confirmação de `refunded` na API oficial do PSP é responsabilidade do
-- chamador (webhook/polling) ANTES de chamar esta RPC — o webhook é só
-- gatilho e nunca revoga sozinho (trava 2). O acesso cai em no máximo 2 h
-- pela fatia do Session-Timeout (trava 4, decisão RADIUS — PR 3).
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

  return jsonb_build_object('result', 'applied');
end;
$$;

revoke all on function public.refund_pix_pass(text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.refund_pix_pass(text, text, timestamptz) to service_role;
