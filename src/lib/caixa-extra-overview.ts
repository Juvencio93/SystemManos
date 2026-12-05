/**
 * Caixa Extra — visão geral por filial (funções puras, sem banco).
 *
 * A mesma agregação alimenta a tabela do ADM na rota /caixa-extra e os
 * testes em `caixa-extra-overview.test.ts`. Regras:
 * - 1 linha por unidade (filial ou sede: a empresa de uma só unidade
 *   opera o hotspot na sede, e é nela que o dono configura o
 *   Recebimento Pix).
 * - PSP: "não configurado" quando não há linha em `branch_pix_configs`.
 * - Passes pagos: `wifi_paid_passes` com `status = 'paid'`.
 * - Receita: soma de `wifi_paid_charges.amount_cents` dos passes pagos,
 *   com base em `paid_at` (da cobrança; cai para o `paid_at` do passe
 *   quando a cobrança não tem o campo) — hoje / 7 dias / 30 dias.
 * - "Hoje" começa à meia-noite no fuso informado (padrão
 *   America/Sao_Paulo); 7d/30d são janelas corridas de 24h.
 */
export type CaixaExtraOverviewUnit = {
  branchId: string;
  companyId: string;
  companyName: string;
  branchName: string;
  /** true quando a unidade é a sede da empresa (is_headquarters). */
  isHeadquarters: boolean;
};

export type CaixaExtraPspProvider = "asaas" | "mercadopago" | "efi" | "lynxpix";

export type CaixaExtraPspStatus = "active" | "pending" | "error" | "disabled";

export type CaixaExtraOverviewRow = CaixaExtraOverviewUnit & {
  pspProvider: CaixaExtraPspProvider | null;
  pspStatus: CaixaExtraPspStatus | null;
  activePlans: number;
  paidPasses: number;
  revenueTodayCents: number;
  revenue7dCents: number;
  revenue30dCents: number;
};

export type CaixaExtraOverviewTotals = {
  activePlans: number;
  paidPasses: number;
  revenueTodayCents: number;
  revenue7dCents: number;
  revenue30dCents: number;
};

export type CaixaExtraOverviewInput = {
  units: CaixaExtraOverviewUnit[];
  configs: { branchId: string; pspProvider: string | null; status: string }[];
  plans: { branchId: string; isActive: boolean }[];
  paidPasses: { id: string; branchId: string; paidAt: string | null }[];
  charges: { passId: string; amountCents: number; paidAt: string | null }[];
  now?: Date;
  timezone?: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function isPspProvider(value: string | null): value is CaixaExtraPspProvider {
  return value === "asaas" || value === "mercadopago" || value === "efi" || value === "lynxpix";
}

function isPspStatus(value: string): value is CaixaExtraPspStatus {
  return value === "active" || value === "pending" || value === "error" || value === "disabled";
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

function parsePaidAt(value: string | null | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

export function summarizeCaixaExtraOverview(input: CaixaExtraOverviewInput): {
  rows: CaixaExtraOverviewRow[];
  totals: CaixaExtraOverviewTotals;
} {
  const now = input.now ?? new Date();
  const timezone = input.timezone?.trim() || "America/Sao_Paulo";
  const nowMs = now.getTime();
  const todayStart = startOfDayInTimezone(now, timezone);
  // Fuso inválido: "hoje" vira a janela corrida de 24h (fail-open, nunca
  // zera a receita por erro de fuso).
  const todayStartMs = todayStart ? todayStart.getTime() : nowMs - DAY_MS;
  const window7dMs = nowMs - 7 * DAY_MS;
  const window30dMs = nowMs - 30 * DAY_MS;

  const configByBranch = new Map<string, { pspProvider: string | null; status: string }>();
  for (const config of input.configs) {
    if (!configByBranch.has(config.branchId)) {
      configByBranch.set(config.branchId, config);
    }
  }

  const activePlansByBranch = new Map<string, number>();
  for (const plan of input.plans) {
    if (!plan.isActive) continue;
    activePlansByBranch.set(plan.branchId, (activePlansByBranch.get(plan.branchId) ?? 0) + 1);
  }

  const paidPassById = new Map<string, { branchId: string; paidAt: string | null }>();
  const paidPassesByBranch = new Map<string, number>();
  for (const pass of input.paidPasses) {
    paidPassById.set(pass.id, { branchId: pass.branchId, paidAt: pass.paidAt });
    paidPassesByBranch.set(pass.branchId, (paidPassesByBranch.get(pass.branchId) ?? 0) + 1);
  }

  const revenueByBranch = new Map<string, { today: number; days7: number; days30: number }>();
  for (const charge of input.charges) {
    // Só contam cobranças de passes pagos (a cobrança nasce no settle).
    const pass = paidPassById.get(charge.passId);
    if (!pass) continue;
    const amount = Number(charge.amountCents);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const paidAtMs = parsePaidAt(charge.paidAt ?? pass.paidAt);
    // Sem data de pagamento não dá para colocar a cobrança numa janela.
    if (paidAtMs === null || paidAtMs > nowMs) continue;
    const entry = revenueByBranch.get(pass.branchId) ?? { today: 0, days7: 0, days30: 0 };
    if (paidAtMs >= todayStartMs) entry.today += amount;
    if (paidAtMs >= window7dMs) entry.days7 += amount;
    if (paidAtMs >= window30dMs) entry.days30 += amount;
    revenueByBranch.set(pass.branchId, entry);
  }

  const rows: CaixaExtraOverviewRow[] = input.units.map((unit) => {
    const config = configByBranch.get(unit.branchId);
    const revenue = revenueByBranch.get(unit.branchId) ?? { today: 0, days7: 0, days30: 0 };
    return {
      ...unit,
      pspProvider: config && isPspProvider(config.pspProvider) ? config.pspProvider : null,
      pspStatus: config && isPspStatus(config.status) ? config.status : null,
      activePlans: activePlansByBranch.get(unit.branchId) ?? 0,
      paidPasses: paidPassesByBranch.get(unit.branchId) ?? 0,
      revenueTodayCents: revenue.today,
      revenue7dCents: revenue.days7,
      revenue30dCents: revenue.days30,
    };
  });

  rows.sort(
    (a, b) =>
      a.companyName.localeCompare(b.companyName, "pt-BR") ||
      a.branchName.localeCompare(b.branchName, "pt-BR"),
  );

  const totals: CaixaExtraOverviewTotals = {
    activePlans: 0,
    paidPasses: 0,
    revenueTodayCents: 0,
    revenue7dCents: 0,
    revenue30dCents: 0,
  };
  for (const row of rows) {
    totals.activePlans += row.activePlans;
    totals.paidPasses += row.paidPasses;
    totals.revenueTodayCents += row.revenueTodayCents;
    totals.revenue7dCents += row.revenue7dCents;
    totals.revenue30dCents += row.revenue30dCents;
  }

  return { rows, totals };
}
