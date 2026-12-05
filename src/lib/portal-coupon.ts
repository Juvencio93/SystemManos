// Cupom pós-login do portal (debate fechado com o Gemini, 04/12/2026).
//
// O cupom é SÓ a exibição de um código configurado pelo lojista na campanha:
// não gera desconto, não valida uso e não registra resgate. Quem valida o
// código é o caixa do estabelecimento, fora do sistema — o portal apenas
// mostra o código (e a regra em texto simples) na tela de sucesso, depois
// do check-in. Sem código configurado, a tela de sucesso não muda.
export type PortalCoupon = {
  /** Código promocional exatamente como o lojista digitou. */
  code: string;
  /** Validade / regra em texto simples (ex.: "Válido até 31/12, uma vez por cliente"). */
  terms: string | null;
};

export const MAX_COUPON_CODE_LENGTH = 40;
export const MAX_COUPON_TERMS_LENGTH = 200;

/**
 * Normaliza o cupom vindo do banco ou do formulário. Código vazio (ou só
 * espaços) = sem cupom: devolve null e a tela de sucesso fica como hoje.
 */
export function normalizePortalCoupon(
  code: string | null | undefined,
  terms: string | null | undefined,
): PortalCoupon | null {
  const cleanCode = (code ?? "").trim().slice(0, MAX_COUPON_CODE_LENGTH);
  if (!cleanCode) return null;
  const cleanTerms = (terms ?? "").trim().slice(0, MAX_COUPON_TERMS_LENGTH);
  return { code: cleanCode, terms: cleanTerms || null };
}
