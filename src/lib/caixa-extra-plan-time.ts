/**
 * Tempo do plano em HORAS (Caixa Extra): o cliente digita o tempo em horas
 * e o sistema converte internamente para minutos — o banco continua
 * guardando `duration_minutes` e a RPC não muda.
 */

/** "1,5" ou "1.5" -> 90 minutos. Inválido ou <= 0 -> null. */
export function parseHoursToMinutes(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const hours = Number(trimmed.replace(",", "."));
  if (!Number.isFinite(hours) || hours <= 0) return null;
  return Math.round(hours * 60);
}

/**
 * Minutos do banco -> texto em horas para o formulário (pt-BR).
 * 120 -> "2"; 90 -> "1,5"; 45 -> "0,75". Arredonda para 2 casas.
 */
export function minutesToHoursLabel(minutes: number): string {
  const hours = minutes / 60;
  if (Number.isInteger(hours)) return String(hours);
  const rounded = Math.round(hours * 100) / 100;
  return String(rounded).replace(".", ",");
}
