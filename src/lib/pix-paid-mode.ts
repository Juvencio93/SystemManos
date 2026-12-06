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

type LocalDateParts = {
  year: number;
  month: number;
  day: number;
  weekday: string;
  hour: number;
  minute: number;
};

/** Data/hora local completa de um instante, no fuso informado. */
function localDateParts(now: Date, timezone: string): LocalDateParts | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const get = (type: string) => parts.find((part) => part.type === type)?.value;
    const weekday = (get("weekday") ?? "").slice(0, 3).toLowerCase();
    const year = Number(get("year"));
    const month = Number(get("month"));
    const day = Number(get("day"));
    const hour = Number(get("hour"));
    const minute = Number(get("minute"));
    if (
      !(WEEKDAYS as readonly string[]).includes(weekday) ||
      [year, month, day, hour, minute].some((value) => Number.isNaN(value))
    ) {
      return null;
    }
    // Com hour12:false alguns ambientes devolvem "24" para a meia-noite
    // do mesmo dia informado pelo formatador.
    return { year, month, day, weekday, hour: hour % 24, minute };
  } catch {
    return null;
  }
}

/**
 * Horário de parede (ano/mês/dia/hora/minuto) num fuso → instante UTC.
 * Resolve o deslocamento do fuso por aproximação iterativa (converge em
 * 2 passos; o Brasil não tem horário de verão desde 2019, mas a conta
 * segue correta em qualquer fuso).
 */
function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date | null {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const parts = localDateParts(new Date(guess), timezone);
    if (!parts) return null;
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    const diff = asUtc - target;
    if (diff === 0) return new Date(guess);
    guess -= diff;
  }
  return new Date(guess);
}

/**
 * Próxima abertura do Wi-Fi grátis (item 13/M17) — o instante em que o
 * modo vira "gratis" pela agenda, ou null quando não há próxima abertura
 * (override manual, sem agenda, dado inválido). Só faz sentido chamar
 * quando o modo atual é "pago": a próxima abertura é sempre a próxima
 * janela da agenda estritamente depois de `now` (a virada de dia já
 * está embutida — a abertura de hoje vale mesmo com `close <= open`).
 */
export function nextFreeAt(input: {
  manualOverride: boolean;
  autoSchedule: PaidModeSchedule | null;
  timezone?: string;
  now?: Date;
}): Date | null {
  if (input.manualOverride) return null;

  const schedule = input.autoSchedule;
  if (
    !schedule ||
    typeof schedule !== "object" ||
    Array.isArray(schedule) ||
    Object.keys(schedule).length === 0
  ) {
    return null;
  }

  const timezone = input.timezone?.trim() || "America/Sao_Paulo";
  const now = input.now ?? new Date();
  const todayParts = localDateParts(now, timezone);
  if (!todayParts) return null;

  let best: number | null = null;
  for (let offset = 0; offset < 8; offset++) {
    const day = new Date(
      Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day + offset),
    );
    const weekday = WEEKDAYS[day.getUTCDay()];
    const window = windowFor(schedule, weekday);
    if (window === null) return null;
    if (!window) continue;
    const open = zonedTimeToUtc(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      Math.floor(window.open / 60),
      window.open % 60,
      timezone,
    );
    if (!open) return null;
    const ms = open.getTime();
    if (ms > now.getTime() && (best === null || ms < best)) best = ms;
  }
  return best === null ? null : new Date(best);
}
