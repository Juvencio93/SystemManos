/**
 * Decisão grátis/pago do Caixa Extra — função pura (arquitetura §6.1).
 *
 * A mesma função é usada no loader do portal e no `radius-authorize`, para a
 * decisão nunca divergir entre os dois pontos. Sem imports de servidor: pode
 * ser testada e reutilizada em qualquer ambiente.
 *
 * Regras (§6.1):
 * - `manualOverride = true` → PAGO (24h, ignora o calendário).
 * - `manualOverride = false` + `autoSchedule = null` → GRÁTIS.
 * - Dentro da janela de hoje (no fuso da filial) → GRÁTIS; fora → PAGO.
 * - Janela com `close <= open` significa virada de dia (ex.: 18:00–02:00):
 *   aberto se `agora >= open` OU `agora < close` — incluindo a madrugada
 *   seguinte, que pertence à janela do dia anterior.
 * - Qualquer dado inválido (hora malformada, fuso desconhecido) → GRÁTIS
 *   (fail-open: nada pode travar o Wi-Fi gratuito por erro do Caixa Extra).
 */
export type PaidModeSchedule = Record<string, { open: string; close: string }>;

export type PaidMode = "gratis" | "pago";

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** "HH:MM" → minutos desde a meia-noite, ou null quando malformado. */
function parseTime(value: unknown): number | null {
  if (typeof value !== "string" || !TIME_RE.test(value)) return null;
  const [hoursText, minutesText] = value.split(":");
  const hours = Number(hoursText);
  const minutes = Number(minutesText);
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return null;
  return hours * 60 + minutes;
}

type LocalParts = { weekday: string; minutes: number };

/** Dia da semana (mon..sun) e minutos desde a meia-noite, no fuso informado. */
function localParts(now: Date, timezone: string): LocalParts | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const get = (type: string) => parts.find((part) => part.type === type)?.value;
    const weekday = (get("weekday") ?? "").slice(0, 3).toLowerCase();
    const hour = Number(get("hour"));
    const minute = Number(get("minute"));
    if (
      !(WEEKDAYS as readonly string[]).includes(weekday) ||
      Number.isNaN(hour) ||
      Number.isNaN(minute)
    ) {
      return null;
    }
    // Com hour12:false alguns ambientes devolvem "24" para a meia-noite.
    return { weekday, minutes: (hour % 24) * 60 + minute };
  } catch {
    return null;
  }
}

type DayWindow = { open: number; close: number };

/**
 * Janela de um dia da agenda: o objeto `{open, close}` validado, `undefined`
 * quando o dia não tem janela (fechado) e `null` quando está malformado
 * (fail-open: quem chama devolve GRÁTIS).
 */
function windowFor(
  schedule: PaidModeSchedule,
  day: string | undefined,
): DayWindow | undefined | null {
  if (!day) return undefined;
  const entry: unknown = (schedule as Record<string, unknown>)[day];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const open = parseTime((entry as { open?: unknown }).open);
  const close = parseTime((entry as { close?: unknown }).close);
  if (open === null || close === null) return null;
  return { open, close };
}

export function resolvePaidMode(input: {
  manualOverride: boolean;
  autoSchedule: PaidModeSchedule | null;
  timezone?: string;
  now?: Date;
}): PaidMode {
  if (input.manualOverride) return "pago";

  const schedule = input.autoSchedule;
  if (
    !schedule ||
    typeof schedule !== "object" ||
    Array.isArray(schedule) ||
    Object.keys(schedule).length === 0
  ) {
    // Sem agenda (ou agenda vazia) = sem Caixa Extra automático.
    return "gratis";
  }

  const timezone = input.timezone?.trim() || "America/Sao_Paulo";
  const local = localParts(input.now ?? new Date(), timezone);
  if (!local) return "gratis";

  const todayIndex = (WEEKDAYS as readonly string[]).indexOf(local.weekday);
  const yesterdayKey = WEEKDAYS[(todayIndex + 6) % 7];

  const today = windowFor(schedule, local.weekday);
  if (today === null) return "gratis";
  if (today) {
    if (today.close > today.open) {
      if (local.minutes >= today.open && local.minutes < today.close) return "gratis";
    } else {
      // Virada de dia: aberto de `open` até a meia-noite e da meia-noite até `close`.
      if (local.minutes >= today.open || local.minutes < today.close) return "gratis";
    }
  }

  // A madrugada de hoje pode pertencer à janela de ontem (ex.: sábado
  // 22:00–02:00 cobre o domingo às 01:00). Só vale o trecho pós-meia-noite.
  const yesterday = windowFor(schedule, yesterdayKey);
  if (yesterday === null) return "gratis";
  if (yesterday && yesterday.close <= yesterday.open && local.minutes < yesterday.close) {
    return "gratis";
  }

  return "pago";
}
