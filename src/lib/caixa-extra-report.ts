/**
 * Caixa Extra — relatório de vendas por filial (funções puras, sem banco).
 *
 * A mesma agregação alimenta o painel de vendas da rota /caixa-extra e os
 * testes em `caixa-extra-report.test.ts`. Regras:
 * - Fonte: `wifi_paid_charges` (1 linha por cobrança confirmada), com o
 *   nome do plano vindo de `wifi_paid_passes` + `wifi_paid_plans`.
 * - `paid_at` da cobrança; cai para o `paid_at` do passe quando a cobrança
 *   não tem o campo (mesmo padrão da visão geral).
 * - Janelas no fuso da filial (padrão America/Sao_Paulo): "hoje" começa à
 *   meia-noite local; 7d/30d são janelas corridas de 24h.
 * - Horário de pico: a hora local (0–23) com mais vendas nos últimos 30
 *   dias; empate desempatado por receita e, depois, pela hora mais cedo.
 * - Ticket médio: receita dos últimos 30 dias / vendas dos últimos 30 dias.
 * - Série diária: 7 dias terminando hoje (o mais antigo primeiro).
 * - Série por hora: 24 horas locais, últimos 30 dias.
 * - Últimas vendas: as 10 cobranças mais recentes (a mais nova primeiro).
 */

export type CaixaExtraReportCharge = {
  passId: string;
  amountCents: number;
  paidAt: string | null;
};

export type CaixaExtraReportPass = {
  id: string;
  planName: string | null;
  paidAt: string | null;
};

export type CaixaExtraReportInput = {
  charges: CaixaExtraReportCharge[];
  passes: CaixaExtraReportPass[];
  now?: Date;
  timezone?: string;
};

export type CaixaExtraReportDay = {
  /** Data local (yyyy-mm-dd) no fuso da filial. */
  date: string;
  /** Rótulo curto (dd/MM). */
  label: string;
  revenueCents: number;
  sales: number;
};

export type CaixaExtraReportHour = {
  hour: number;
  sales: number;
  revenueCents: number;
};

export type CaixaExtraReportSale = {
  paidAt: string;
  planName: string | null;
  amountCents: number;
};

export type CaixaExtraReport = {
  revenueTodayCents: number;
  salesToday: number;
  revenue7dCents: number;
  sales7d: number;
  revenue30dCents: number;
  sales30d: number;
  averageTicketCents: number;
  peakHour: CaixaExtraReportHour | null;
  dailySeries: CaixaExtraReportDay[];
  hourlySeries: CaixaExtraReportHour[];
  recentSales: CaixaExtraReportSale[];
};

const DAY_MS = 24 * 60 * 60 * 1000;

function parsePaidAt(value: string | null | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/** Offset do fuso em relação a UTC, em ms, para a data informada. */
function timezoneOffsetMs(timezone: string, date: Date): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(date);
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    const hour = get("hour");
    const minute = get("minute");
    const second = get("second");
    if (
      Number.isNaN(get("year")) ||
      Number.isNaN(get("month")) ||
      Number.isNaN(get("day")) ||
      Number.isNaN(hour) ||
      Number.isNaN(minute) ||
      Number.isNaN(second)
    ) {
      return null;
    }
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), hour % 24, minute, second);
    return asUtc - Math.floor(date.getTime() / 1000) * 1000;
  } catch {
    return null;
  }
}

/** Meia-noite do dia de `now` no fuso informado (null quando o fuso é inválido). */
function startOfDayInTimezone(now: Date, timezone: string): Date | null {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    const year = get("year");
    const month = get("month");
    const day = get("day");
    if (Number.isNaN(year) || Number.isNaN(month) || Number.isNaN(day)) return null;
    const utcMidnight = Date.UTC(year, month - 1, day);
    const offset = timezoneOffsetMs(timezone, new Date(utcMidnight));
    if (offset === null) return null;
    return new Date(utcMidnight - offset);
  } catch {
    return null;
  }
}

/** Partes locais (data yyyy-mm-dd e hora 0–23) de um instante no fuso. */
function localParts(timeMs: number, timezone: string): { date: string; hour: number } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hour12: false,
    }).formatToParts(new Date(timeMs));
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    const date = `${get("year")}-${get("month")}-${get("day")}`;
    const hour = Number(get("hour")) % 24;
    if (date.includes("undefined") || Number.isNaN(hour)) return null;
    return { date, hour };
  } catch {
    return null;
  }
}

export function summarizeCaixaExtraSalesReport(input: CaixaExtraReportInput): CaixaExtraReport {
  const now = input.now ?? new Date();
  const timezone = input.timezone ?? "America/Sao_Paulo";
  const todayStart = startOfDayInTimezone(now, timezone) ?? new Date(now.getTime() - (now.getTime() % DAY_MS));
  const window7d = now.getTime() - 7 * DAY_MS;
  const window30d = now.getTime() - 30 * DAY_MS;

  const passById = new Map(input.passes.map((pass) => [pass.id, pass]));

  type Sale = { timeMs: number; amountCents: number; planName: string | null };
  const sales: Sale[] = [];
  for (const charge of input.charges) {
    const pass = passById.get(charge.passId);
    const timeMs = parsePaidAt(charge.paidAt) ?? parsePaidAt(pass?.paidAt);
    if (timeMs === null) continue;
    sales.push({ timeMs, amountCents: charge.amountCents, planName: pass?.planName ?? null });
  }

  const inWindow = (sale: Sale, fromMs: number) => sale.timeMs >= fromMs && sale.timeMs <= now.getTime();
  const sum = (list: Sale[]) => list.reduce((total, sale) => total + sale.amountCents, 0);

  const todaySales = sales.filter((sale) => sale.timeMs >= todayStart.getTime());
  const sales7d = sales.filter((sale) => inWindow(sale, window7d));
  const sales30d = sales.filter((sale) => inWindow(sale, window30d));

  // Série diária: 7 dias terminando hoje.
  const dailySeries: CaixaExtraReportDay[] = [];
  for (let back = 6; back >= 0; back -= 1) {
    const dayStart = new Date(todayStart.getTime() - back * DAY_MS);
    const parts = localParts(dayStart.getTime() + 60_000, timezone);
    const date = parts?.date ?? dayStart.toISOString().slice(0, 10);
    const label = date.slice(8, 10) + "/" + date.slice(5, 7);
    const daySales = sales.filter((sale) => {
      const local = localParts(sale.timeMs, timezone);
      return local?.date === date;
    });
    dailySeries.push({ date, label, revenueCents: sum(daySales), sales: daySales.length });
  }

  // Série por hora: 24 horas locais, últimos 30 dias.
  const hourlySeries: CaixaExtraReportHour[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    sales: 0,
    revenueCents: 0,
  }));
  for (const sale of sales30d) {
    const local = localParts(sale.timeMs, timezone);
    if (!local) continue;
    const bucket = hourlySeries[local.hour];
    if (!bucket) continue;
    bucket.sales += 1;
    bucket.revenueCents += sale.amountCents;
  }

  let peakHour: CaixaExtraReportHour | null = null;
  for (const bucket of hourlySeries) {
    if (bucket.sales === 0) continue;
    if (
      !peakHour ||
      bucket.sales > peakHour.sales ||
      (bucket.sales === peakHour.sales && bucket.revenueCents > peakHour.revenueCents)
    ) {
      peakHour = { ...bucket };
    }
  }

  const recentSales: CaixaExtraReportSale[] = [...sales]
    .sort((a, b) => b.timeMs - a.timeMs)
    .slice(0, 10)
    .map((sale) => ({
      paidAt: new Date(sale.timeMs).toISOString(),
      planName: sale.planName,
      amountCents: sale.amountCents,
    }));

  return {
    revenueTodayCents: sum(todaySales),
    salesToday: todaySales.length,
    revenue7dCents: sum(sales7d),
    sales7d: sales7d.length,
    revenue30dCents: sum(sales30d),
    sales30d: sales30d.length,
    averageTicketCents:
      sales30d.length > 0 ? Math.round(sum(sales30d) / sales30d.length) : 0,
    peakHour,
    dailySeries,
    hourlySeries,
    recentSales,
  };
}
