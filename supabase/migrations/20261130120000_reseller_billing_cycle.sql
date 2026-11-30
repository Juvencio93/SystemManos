-- Bloco 2 da frente de revenda: ciclo de faturamento por empresa (30 dias),
-- carência de 5 dias, extrato de consumo de créditos e white-label leve.
--
-- 100% IDEMPOTENTE (ordem do Gemini 30/11 19:45): pode rodar direto no SQL
-- Editor quantas vezes for preciso — ADD COLUMN IF NOT EXISTS, CREATE TABLE
-- IF NOT EXISTS, ENABLE ROW LEVEL SECURITY sem policies, backfills com
-- ON CONFLICT DO NOTHING.
--
-- O que nasce aqui:
--   companies.billing_status ('active' | 'past_due' | 'suspended', default
--     'active'), current_cycle (int, default 1), current_period_end e
--     grace_period_end (timestamptz, nulos até o primeiro ciclo).
--   reseller_credit_consumptions — UM débito por empresa por ciclo
--     (UNIQUE (company_id, cycle_number)); é o extrato de créditos e a
--     trava contra débito duplicado (o cron e o webhook PIX Asaas podem
--     concorrer — quem chega segundo esbarra no UNIQUE).
--   resellers.brand_name / brand_logo_url — white-label leve.
--   reseller_debit_credit_for_cycle(p_company_id, p_cycle_number) — o ÚNICO
--     caminho de débito do ciclo: reserva o ciclo (UNIQUE), debita FIFO do
--     lote válido mais antigo e registra o consumo, tudo numa transação.
--     Só service_role executa (o cron e o webhook chamam pelo servidor).
--   reseller_consume_credit_for_unit — redefinida para registrar também o
--     ciclo 1 em reseller_credit_consumptions quando a ativação é de matriz
--     (a MESMA lógica de registro da renovação, como pediu o Gemini).
--
-- Backfill (hoje 0 empresas vinculadas — trivial, mas a regra fica
-- registrada): empresa vinculada ganha current_period_end = created_at +
-- 30 dias; o ciclo 1 é registrado a partir das alocações de matriz já
-- existentes (reseller_credit_allocations, unit_type = 'matriz').
--
-- Segurança de deploy: o código do Bloco 2 pode ir para produção ANTES
-- desta migration — o job de renovação e a carteira tratam a ausência das
-- colunas/tabela como "recurso indisponível" (no-op) em vez de quebrar.

-- 1. Ciclo de faturamento em companies.
ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS billing_status text NOT NULL DEFAULT 'active';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'companies_billing_status_check'
  ) THEN
    ALTER TABLE public.companies
      ADD CONSTRAINT companies_billing_status_check
      CHECK (billing_status IN ('active', 'past_due', 'suspended'));
  END IF;
END $$;
ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS current_cycle integer NOT NULL DEFAULT 1;
ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS current_period_end timestamptz NULL;
ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS grace_period_end timestamptz NULL;

-- Backfill do período: empresa vinculada vence 30 dias depois de criada.
UPDATE public.companies
  SET current_period_end = created_at + interval '30 days'
  WHERE reseller_id IS NOT NULL AND current_period_end IS NULL;

-- 2. Extrato de consumo de créditos (um débito por empresa por ciclo).
CREATE TABLE IF NOT EXISTS public.reseller_credit_consumptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reseller_id uuid NOT NULL REFERENCES public.resellers(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  cycle_number integer NOT NULL CHECK (cycle_number >= 1),
  lot_id uuid NULL REFERENCES public.reseller_credit_lots(id) ON DELETE SET NULL,
  debited_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, cycle_number)
);
CREATE INDEX IF NOT EXISTS idx_reseller_credit_consumptions_reseller
  ON public.reseller_credit_consumptions (reseller_id, debited_at DESC);
CREATE INDEX IF NOT EXISTS idx_reseller_credit_consumptions_company
  ON public.reseller_credit_consumptions (company_id, cycle_number DESC);
ALTER TABLE public.reseller_credit_consumptions ENABLE ROW LEVEL SECURITY;
-- Sem policies (mesmo padrão do projeto): só service_role acessa, via
-- server functions. Nada de leitura direta pelo cliente.

-- Backfill do ciclo 1 a partir das alocações de matriz já existentes.
INSERT INTO public.reseller_credit_consumptions
  (reseller_id, company_id, cycle_number, lot_id, debited_at)
SELECT
  a.reseller_id, a.company_id, 1, a.credit_lot_id,
  COALESCE(a.created_at, now())
FROM public.reseller_credit_allocations a
WHERE a.unit_type = 'matriz'
  AND a.company_id IS NOT NULL
ON CONFLICT (company_id, cycle_number) DO NOTHING;

-- 3. White-label leve em resellers.
ALTER TABLE public.resellers
  ADD COLUMN IF NOT EXISTS brand_name text NULL;
ALTER TABLE public.resellers
  ADD COLUMN IF NOT EXISTS brand_logo_url text NULL;

-- 4. Débito do ciclo — o único caminho de débito da renovação.
--    Atômico: a reserva do ciclo (UNIQUE) é o árbitro da concorrência.
--    Se dois processos tentarem o mesmo ciclo, o segundo recebe
--    'already_debited' em vez de debitar duas vezes.
CREATE OR REPLACE FUNCTION public.reseller_debit_credit_for_cycle(
  p_company_id uuid,
  p_cycle_number integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_company record;
  v_reservation_id uuid;
  v_lot record;
BEGIN
  IF p_cycle_number IS NULL OR p_cycle_number < 1 THEN
    RETURN jsonb_build_object('debited', false, 'reason', 'invalid_cycle');
  END IF;

  SELECT id, reseller_id, billing_status, current_cycle
    INTO v_company
    FROM public.companies
    WHERE id = p_company_id
    FOR UPDATE;
  IF v_company.id IS NULL THEN
    RETURN jsonb_build_object('debited', false, 'reason', 'company_not_found');
  END IF;
  IF v_company.reseller_id IS NULL THEN
    RETURN jsonb_build_object('debited', false, 'reason', 'not_reseller');
  END IF;

  -- Reserva o ciclo: quem chega segundo esbarra no UNIQUE e desiste.
  INSERT INTO public.reseller_credit_consumptions
    (reseller_id, company_id, cycle_number)
  VALUES (v_company.reseller_id, p_company_id, p_cycle_number)
  ON CONFLICT (company_id, cycle_number) DO NOTHING
  RETURNING id INTO v_reservation_id;
  IF v_reservation_id IS NULL THEN
    RETURN jsonb_build_object('debited', false, 'reason', 'already_debited');
  END IF;

  -- FIFO: lote válido mais antigo (vence primeiro, comprou primeiro).
  SELECT id, expires_at INTO v_lot
    FROM public.reseller_credit_lots
    WHERE reseller_id = v_company.reseller_id
      AND remaining_quantity > 0
      AND expires_at > now()
    ORDER BY expires_at ASC, purchased_at ASC
    FOR UPDATE
    LIMIT 1;
  IF v_lot.id IS NULL THEN
    -- Sem saldo: desfaz a reserva para o ciclo poder ser tentado de novo
    -- quando o revendedor comprar créditos.
    DELETE FROM public.reseller_credit_consumptions WHERE id = v_reservation_id;
    RETURN jsonb_build_object('debited', false, 'reason', 'no_balance');
  END IF;

  UPDATE public.reseller_credit_lots
    SET remaining_quantity = remaining_quantity - 1
    WHERE id = v_lot.id;
  UPDATE public.reseller_credit_consumptions
    SET lot_id = v_lot.id, debited_at = now()
    WHERE id = v_reservation_id;

  RETURN jsonb_build_object('debited', true, 'lot_id', v_lot.id);
END;
$$;
REVOKE ALL ON FUNCTION public.reseller_debit_credit_for_cycle(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reseller_debit_credit_for_cycle(uuid, integer) TO service_role;

-- 5. Ativação inicial registra o ciclo 1 pela MESMA lógica de registro.
--    Corpo idêntico ao da migration 20260909140000 (endurecida), com o
--    INSERT em reseller_credit_consumptions ao final da ativação de matriz.
--    Ativação de filial NÃO registra ciclo (o consumo é por empresa, não
--    por unidade).
CREATE OR REPLACE FUNCTION public.reseller_consume_credit_for_unit(
  p_reseller_id uuid, p_unit_type text, p_unit_id uuid, p_company_id uuid, p_branch_id uuid DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE lot_row record;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = auth.uid() AND role::text = 'revenda' AND reseller_id = p_reseller_id
  ) THEN RAISE EXCEPTION 'Sem permissão para consumir créditos desta revenda.'; END IF;
  IF p_unit_type NOT IN ('matriz', 'filial') THEN RAISE EXCEPTION 'Tipo de unidade inválido.'; END IF;
  IF p_unit_type = 'matriz' AND NOT EXISTS (
    SELECT 1 FROM public.companies WHERE id = p_unit_id AND id = p_company_id AND reseller_id = p_reseller_id
  ) THEN RAISE EXCEPTION 'Unidade inválida para esta revenda.'; END IF;
  IF p_unit_type = 'filial' AND NOT EXISTS (
    SELECT 1 FROM public.branches b JOIN public.companies c ON c.id = b.company_id
    WHERE b.id = p_unit_id AND b.id = p_branch_id AND b.company_id = p_company_id AND c.reseller_id = p_reseller_id
  ) THEN RAISE EXCEPTION 'Unidade inválida para esta revenda.'; END IF;
  IF EXISTS (SELECT 1 FROM public.reseller_credit_allocations WHERE reseller_id = p_reseller_id AND unit_type = p_unit_type AND unit_id = p_unit_id AND expires_at > now()) THEN RETURN true; END IF;
  SELECT id, expires_at INTO lot_row FROM public.reseller_credit_lots WHERE reseller_id = p_reseller_id AND remaining_quantity > 0 AND expires_at > now() ORDER BY expires_at ASC, purchased_at ASC FOR UPDATE LIMIT 1;
  IF lot_row.id IS NULL THEN RETURN false; END IF;
  UPDATE public.reseller_credit_lots SET remaining_quantity = remaining_quantity - 1 WHERE id = lot_row.id;
  INSERT INTO public.reseller_credit_allocations (reseller_id, credit_lot_id, unit_type, unit_id, company_id, branch_id, expires_at) VALUES (p_reseller_id, lot_row.id, p_unit_type, p_unit_id, p_company_id, p_branch_id, lot_row.expires_at);
  -- Ciclo 1 da empresa (só matriz): mesmo registro da renovação — o
  -- extrato fica completo e o débito duplicado é impossível (UNIQUE).
  IF p_unit_type = 'matriz' THEN
    INSERT INTO public.reseller_credit_consumptions (reseller_id, company_id, cycle_number, lot_id)
    VALUES (p_reseller_id, p_company_id, 1, lot_row.id)
    ON CONFLICT (company_id, cycle_number) DO NOTHING;
  END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.reseller_consume_credit_for_unit(uuid, text, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reseller_consume_credit_for_unit(uuid, text, uuid, uuid, uuid) TO authenticated, service_role;
