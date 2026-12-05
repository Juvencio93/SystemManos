-- Caixa Extra v1 — LynxPix como 4ª opção de PSP (PR: feat/caixa-extra-lynxpix-adapter).
--
-- O limite de 3 PSPs vira 4 (decisão do Gabriel, 05/12/2026): a LynxPix
-- entra como opção para comércios sem conta PJ (cadastro em CPF).
--
-- NÃO APLICADA EM PRODUÇÃO NESTA PR: só o arquivo. Aplicar no Supabase
-- (TechBrothers) pelo SQL Editor antes de ativar a LynxPix numa filial —
-- sem ela, salvar `psp_provider = 'lynxpix'` falha no CHECK e a filial
-- continua sem Caixa Extra (fail-open no portal gratuito).
--
-- As CHECKs originais (migration 20261205120000) foram criadas inline,
-- sem nome explícito — por isso o bloco abaixo localiza a constraint
-- pelo catálogo (information_schema) em vez de assumir o nome gerado
-- pelo Postgres, e só recria quando a constraint existe.

do $$
declare
  v_constraint text;
begin
  -- branch_pix_configs.psp_provider: ('asaas','mercadopago','efi') -> + 'lynxpix'
  select constraint_name into v_constraint
  from information_schema.constraint_column_usage
  where table_schema = 'public'
    and table_name = 'branch_pix_configs'
    and column_name = 'psp_provider';
  if v_constraint is not null then
    execute format('alter table public.branch_pix_configs drop constraint %I', v_constraint);
  end if;
  alter table public.branch_pix_configs
    add constraint branch_pix_configs_psp_provider_check
    check (psp_provider in ('asaas', 'mercadopago', 'efi', 'lynxpix'));

  -- wifi_paid_passes.psp_provider: ('asaas','mercadopago','efi') -> + 'lynxpix'
  select constraint_name into v_constraint
  from information_schema.constraint_column_usage
  where table_schema = 'public'
    and table_name = 'wifi_paid_passes'
    and column_name = 'psp_provider';
  if v_constraint is not null then
    execute format('alter table public.wifi_paid_passes drop constraint %I', v_constraint);
  end if;
  alter table public.wifi_paid_passes
    add constraint wifi_paid_passes_psp_provider_check
    check (psp_provider in ('asaas', 'mercadopago', 'efi', 'lynxpix'));
end $$;
