-- Cupom pós-login do portal (debate fechado com o Gemini, 04/12/2026):
-- código promocional configurável pelo lojista por campanha, exibido na
-- tela de sucesso depois do check-in. O cupom é SÓ a exibição do código
-- (não gera desconto nem valida uso) — por isso são só dois campos de
-- texto simples na campanha, sem tabela nova.
--
-- 100% IDEMPOTENTE: pode rodar direto no SQL Editor quantas vezes for
-- preciso — ADD COLUMN IF NOT EXISTS.
--
-- O que nasce aqui:
--   campaigns.coupon_code  (text, nulo = sem cupom: a tela de sucesso não muda)
--   campaigns.coupon_terms (text, nulo = sem regra: só o código é exibido)
--
-- Leitura tolerante: o portal busca o cupom numa consulta separada e trata
-- a coluna ausente como "sem cupom" — o portal não quebra se a migration
-- ainda não foi aplicada. O save do editor passa os campos no payload da
-- campanha; sem as colunas, o save falha — aplicar a migration antes de
-- configurar o primeiro cupom.

alter table public.campaigns
  add column if not exists coupon_code text;

alter table public.campaigns
  add column if not exists coupon_terms text;
