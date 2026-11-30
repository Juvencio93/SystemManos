/**
 * Constantes e regras puras do ciclo de faturamento da revenda (Bloco 2).
 *
 * Decisões do Gabriel (29/11):
 * - Renovação aos 30 dias: debita 1 crédito sozinho se houver saldo.
 * - Carência de 5 dias com o Wi-Fi funcionando antes de suspender.
 *
 * Tudo aqui é função pura (sem I/O) para poder testar sem banco.
 */

/** Dias de carência entre o fim do período e a suspensão (ordem dele). */
export const GRACE_PERIOD_DAYS = 5;

/** Duração de cada ciclo de faturamento, em dias. */
export const RENEWAL_CYCLE_DAYS = 30;

export type ResellerBillingStatus = "active" | "past_due" | "suspended";

/** Rótulo do status na linguagem do painel (pt-BR, sem jargão). */
export function billingStatusLabel(status: string | null | undefined): string {
  if (status === "past_due") return "Em carência";
  if (status === "suspended") return "Suspensa";
  return "Em dia";
}

/**
 * Dias inteiros restantes de carência, contados a partir de `now`.
 * 0 quando a carência já acabou (ou não existe). Usa instantes (UTC) —
 * o dia de vencimento é o `grace_period_end` gravado no banco.
 */
export function graceDaysRemaining(
  gracePeriodEndIso: string | null | undefined,
  nowIso?: string | Date,
): number {
  if (!gracePeriodEndIso) return 0;
  const end = new Date(gracePeriodEndIso).getTime();
  const now = nowIso ? new Date(nowIso).getTime() : Date.now();
  if (Number.isNaN(end) || Number.isNaN(now)) return 0;
  return Math.max(0, Math.ceil((end - now) / 86_400_000));
}

/** Soma dias a uma data ISO e devolve ISO (usado no fim do período/carência). */
export function addDaysIso(iso: string | Date, days: number): string {
  const date = new Date(iso);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

/**
 * Fim do período efetivo da empresa: o valor gravado, ou created_at + 30
 * dias quando ainda não foi inicializado (empresa criada antes da
 * migration ou vinculada depois dela — o job inicializa na primeira
 * passada, mas a carteira já mostra a data certa sem esperar o cron).
 */
export function effectivePeriodEndIso(
  currentPeriodEndIso: string | null | undefined,
  createdAtIso: string | null | undefined,
): string | null {
  if (currentPeriodEndIso) return currentPeriodEndIso;
  if (!createdAtIso) return null;
  return addDaysIso(createdAtIso, RENEWAL_CYCLE_DAYS);
}

/** O botão "Renovar agora" só existe para quem está em carência ou suspenso. */
export function canRenewNow(status: string | null | undefined): boolean {
  return status === "past_due" || status === "suspended";
}
