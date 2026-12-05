-- Caixa Extra v1 — PR 1 (correção): o Recebimento Pix ainda não configurado
-- não pode travar a montagem da oferta. `setPaidMode` cria a linha da
-- filial em `pending` sem PSP quando ainda não existe uma, para o modo
-- manual e o horário funcionarem antes do PSP — por isso `psp_provider`
-- passa a ser anulável (NULL = PSP ainda não escolhido, nunca um PSP
-- falso). A cobrança só libera quando o PSP estiver validado e ativo.
--
-- Incremental e idempotente: a migration original (20261205120000) já foi
-- aplicada em produção. O CHECK `psp_provider in (...)` continua valendo
-- para valores não nulos (NULL passa no CHECK do Postgres).
-- NÃO aplicar nada aqui além desta alteração de coluna.

alter table public.branch_pix_configs alter column psp_provider drop not null;
