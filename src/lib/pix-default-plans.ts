/**
 * Planos padrão do Caixa Extra — o padrão fixo do sistema (ordem do
 * Gabriel, 05/12/2026).
 *
 * Toda filial que ativa/configura o Pix pela primeira vez já nasce com
 * esses 3 planos, sem precisar cadastrar na mão. São "valores sugeridos
 * pré-fixados": o dono pode mudar nome, tempo, preço e banda depois, no
 * painel — o padrão é este e só este lugar define os valores.
 *
 * A semeadura vive em `seedDefaultPaidPlans` (`caixa-extra.functions.ts`):
 * só cria quando a filial ainda não tem NENHUM plano, e nunca duplica.
 */

export type DefaultPaidPlan = {
  /** Nome exibido no portal pago (com emoji, como o Gabriel definiu). */
  name: string;
  /** Duração em minutos. */
  durationMinutes: number;
  /** Preço em centavos. */
  amountCents: number;
  /** Download em kbps (null = herda a banda da filial). */
  downloadKbps: number | null;
  /** Upload em kbps (null = herda a banda da filial). */
  uploadKbps: number | null;
};

export const DEFAULT_PAID_PLANS: readonly DefaultPaidPlan[] = [
  {
    name: "Help-Me! 🥹",
    durationMinutes: 30,
    amountCents: 400,
    downloadKbps: 10000,
    uploadKbps: 5000,
  },
  {
    name: "Xii Vai Demorar. 😌",
    durationMinutes: 60,
    amountCents: 600,
    downloadKbps: 20000,
    uploadKbps: 10000,
  },
  {
    name: "É Rapidinho. 😅",
    durationMinutes: 120,
    amountCents: 1000,
    downloadKbps: 35000,
    uploadKbps: 20000,
  },
];
