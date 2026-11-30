import { describe, expect, it } from "vitest";

import {
  billingStatusLabel,
  canRenewNow,
  effectivePeriodEndIso,
  graceDaysRemaining,
  GRACE_PERIOD_DAYS,
  RENEWAL_CYCLE_DAYS,
} from "./reseller-billing.constants";
import {
  processCompanyBilling,
  renewDueCompaniesForReseller,
  renewResellerCompanyNow,
  runResellerBillingRenewal,
  type BillingAdminClient,
  type BillingCompanyRow,
} from "./reseller-billing-renewal.server";

// ---------------------------------------------------------------------------
// Constantes e regras puras
// ---------------------------------------------------------------------------

describe("reseller billing constants (Bloco 2)", () => {
  it("carência é de 5 dias e o ciclo é de 30 dias (decisão do Gabriel)", () => {
    expect(GRACE_PERIOD_DAYS).toBe(5);
    expect(RENEWAL_CYCLE_DAYS).toBe(30);
  });

  it("graceDaysRemaining conta dias inteiros e zera após o fim", () => {
    expect(graceDaysRemaining("2026-12-20T12:00:00.000Z", "2026-12-15T12:00:00.000Z")).toBe(5);
    expect(graceDaysRemaining("2026-12-15T12:00:00.000Z", "2026-12-15T12:00:00.000Z")).toBe(0);
    expect(graceDaysRemaining("2026-12-10T12:00:00.000Z", "2026-12-15T12:00:00.000Z")).toBe(0);
    expect(graceDaysRemaining(null)).toBe(0);
  });

  it("effectivePeriodEndIso usa created_at + 30d quando não há período", () => {
    expect(effectivePeriodEndIso(null, "2026-11-01T10:00:00.000Z")).toBe(
      "2026-12-01T10:00:00.000Z",
    );
    expect(effectivePeriodEndIso("2026-12-10T00:00:00.000Z", "2026-11-01T10:00:00.000Z")).toBe(
      "2026-12-10T00:00:00.000Z",
    );
  });

  it("rótulos e Renovar agora só para carência e suspensa", () => {
    expect(billingStatusLabel("active")).toBe("Em dia");
    expect(billingStatusLabel("past_due")).toBe("Em carência");
    expect(billingStatusLabel("suspended")).toBe("Suspensa");
    expect(canRenewNow("past_due")).toBe(true);
    expect(canRenewNow("suspended")).toBe(true);
    expect(canRenewNow("active")).toBe(false);
    expect(canRenewNow(null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Fake do Supabase com a semântica real da RPC de débito
// ---------------------------------------------------------------------------

type Lot = { id: string; reseller_id: string; remaining_quantity: number; expires_at: string; purchased_at: string };
type Allocation = { company_id: string; reseller_id: string; credit_lot_id: string; unit_type: string; allocated_at: string };
type Consumption = { id: string; reseller_id: string; company_id: string; cycle_number: number; lot_id: string | null };

const NOW = new Date("2026-12-15T12:00:00.000Z");
const RESELLER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_RESELLER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function company(overrides: Partial<BillingCompanyRow> = {}): BillingCompanyRow {
  return {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    name: "Bar do Zé",
    trade_name: null,
    reseller_id: RESELLER,
    billing_status: "active",
    current_cycle: 1,
    current_period_end: "2026-12-14T12:00:00.000Z",
    grace_period_end: null,
    created_at: "2026-11-14T12:00:00.000Z",
    monthly_price: 150,
    ...overrides,
  };
}

function lot(overrides: Partial<Lot> = {}): Lot {
  return {
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    reseller_id: RESELLER,
    remaining_quantity: 2,
    expires_at: "2027-01-15T12:00:00.000Z",
    purchased_at: "2026-11-15T12:00:00.000Z",
    ...overrides,
  };
}

/** Query builder encadeável mínimo — só os métodos que o motor usa. */
class FakeQuery {
  private rows: Record<string, unknown>[];
  private filters: ((row: Record<string, unknown>) => boolean)[] = [];
  private sort: { key: string; asc: boolean } | null = null;
  private limitN: number | null = null;
  private mode: "select" | "update" | "upsert";
  private patch: Record<string, unknown> = {};
  private table: string;
  private db: Record<string, Record<string, unknown>[]>;

  constructor(db: Record<string, Record<string, unknown>[]>, table: string, mode: "select" | "update" | "upsert" = "select") {
    this.db = db;
    this.table = table;
    this.mode = mode;
    this.rows = db[table] ?? [];
  }

  select() { return this; }
  eq(key: string, value: unknown) { this.filters.push((r) => r[key] === value); return this; }
  not(key: string, op: string, value: unknown) {
    if (op === "is") this.filters.push((r) => r[key] !== value);
    return this;
  }
  in(key: string, values: unknown[]) { this.filters.push((r) => values.includes(r[key])); return this; }
  order(key: string, opts: { ascending: boolean; nullsFirst?: boolean }) { this.sort = { key, asc: opts.ascending }; return this; }
  limit(n: number) { this.limitN = n; return this; }
  update(patch: Record<string, unknown>) { this.mode = "update"; this.patch = patch; return this; }
  upsert(row: Record<string, unknown>, opts: { onConflict: string; ignoreDuplicates: boolean }) {
    this.mode = "upsert";
    const [a = "", b = ""] = opts.onConflict.split(",");
    const exists = this.rows.some((r) => r[a] === row[a] && r[b] === row[b]);
    if (!exists) this.rows.push({ id: `upsert-${this.rows.length}`, ...row });
    return this;
  }
  insert(row: Record<string, unknown>) {
    this.rows.push({ id: `ins-${this.rows.length}`, ...row });
    return this;
  }

  private applyFilters() {
    let out = this.rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.sort) {
      const { key, asc } = this.sort;
      out = [...out].sort((x, y) => {
        const a = x[key] as string | null;
        const b = y[key] as string | null;
        if (a === null && b === null) return 0;
        if (a === null) return 1;
        if (b === null) return -1;
        return asc ? (a < b ? -1 : 1) : (a > b ? -1 : 1);
      });
    }
    if (this.limitN !== null) out = out.slice(0, this.limitN);
    return out;
  }

  async maybeSingle() {
    if (this.mode === "update") {
      for (const row of this.applyFilters()) Object.assign(row, this.patch);
      return { data: null, error: null };
    }
    const rows = this.applyFilters();
    return { data: rows[0] ?? null, error: null };
  }

  async single() { return this.maybeSingle(); }

  then(resolve: (v: { data: unknown; error: null }) => void, reject: (e: unknown) => void) {
    try {
      if (this.mode === "update") {
        for (const row of this.applyFilters()) Object.assign(row, this.patch);
        resolve({ data: null, error: null });
      } else {
        resolve({ data: this.applyFilters(), error: null });
      }
    } catch (e) {
      reject(e);
    }
  }
}

function createFakeAdmin(seed: {
  companies?: BillingCompanyRow[];
  lots?: Lot[];
  allocations?: Allocation[];
  consumptions?: Consumption[];
  resellers?: { id: string; user_id: string | null }[];
  missingSchema?: boolean;
}): { admin: BillingAdminClient; db: Record<string, Record<string, unknown>[]> } {
  const db: Record<string, Record<string, unknown>[]> = {
    companies: [...(seed.companies ?? [])] as unknown as Record<string, unknown>[],
    reseller_credit_lots: [...(seed.lots ?? [])] as unknown as Record<string, unknown>[],
    reseller_credit_allocations: [...(seed.allocations ?? [])] as unknown as Record<string, unknown>[],
    reseller_credit_consumptions: [...(seed.consumptions ?? [])] as unknown as Record<string, unknown>[],
    resellers: [...(seed.resellers ?? [{ id: RESELLER, user_id: "user-reseller" }])] as unknown as Record<string, unknown>[],
    admin_audit_log: [],
    profiles: [],
  };
  const admin = {
    from: (table: string) => {
      if (seed.missingSchema && table === "companies") {
        const err = { code: "PGRST204", message: "Could not find the column 'companies.billing_status' in the schema cache" };
        const thenable = {
          then(resolve: (v: { data: null; error: typeof err }) => void) { resolve({ data: null, error: err }); },
          eq: () => thenable,
        };
        return {
          select: () => ({
            not: () => ({ order: () => thenable, eq: () => thenable }),
            eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: err }) }),
          }),
        };
      }
      return new FakeQuery(db, table);
    },
    rpc: async (fn: string, args?: Record<string, unknown>) => {
      if (fn !== "reseller_debit_credit_for_cycle") {
        return { data: null, error: { message: `função ${fn} não existe`, code: "PGRST202" } };
      }
      const companyId = args?.["p_company_id"] as string;
      const cycle = args?.["p_cycle_number"] as number;
      const company = (db["companies"] as unknown as BillingCompanyRow[]).find((c) => c.id === companyId);
      if (!company) return { data: { debited: false, reason: "company_not_found" }, error: null };
      if (!company.reseller_id) return { data: { debited: false, reason: "not_reseller" }, error: null };
      const consumptions = db["reseller_credit_consumptions"] as unknown as Consumption[];
      if (consumptions.some((c) => c.company_id === companyId && c.cycle_number === cycle)) {
        return { data: { debited: false, reason: "already_debited" }, error: null };
      }
      // Reserva síncrona (como o UNIQUE no Postgres): quem chega segundo vê a reserva.
      const reservation: Consumption = { id: `cons-${consumptions.length}`, reseller_id: company.reseller_id, company_id: companyId, cycle_number: cycle, lot_id: null };
      consumptions.push(reservation);
      const lots = (db["reseller_credit_lots"] as unknown as Lot[])
        .filter((l) => l.reseller_id === company.reseller_id && l.remaining_quantity > 0 && new Date(l.expires_at) > NOW)
        .sort((a, b) => (a.expires_at < b.expires_at ? -1 : a.expires_at > b.expires_at ? 1 : a.purchased_at < b.purchased_at ? -1 : 1));
      const chosen = lots[0];
      if (!chosen) {
        db["reseller_credit_consumptions"] = consumptions.filter((c) => c !== reservation) as unknown as Record<string, unknown>[];
        return { data: { debited: false, reason: "no_balance" }, error: null };
      }
      chosen.remaining_quantity -= 1;
      reservation.lot_id = chosen.id;
      return { data: { debited: true, lot_id: chosen.id }, error: null };
    },
  } as unknown as BillingAdminClient;
  return { admin, db };
}

// ---------------------------------------------------------------------------
// Transições do motor
// ---------------------------------------------------------------------------

describe("reseller billing renewal engine (Bloco 2)", () => {
  it("active vencida com saldo: debita, avança o ciclo e registra o consumo", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [company()],
      lots: [lot()],
    });
    const summary = await runResellerBillingRenewal(admin, NOW);
    expect(summary.available).toBe(true);
    expect(summary.renewed).toBe(1);
    const updated = (db["companies"] as unknown as BillingCompanyRow[])[0]!;
    expect(updated.billing_status).toBe("active");
    expect(updated.current_cycle).toBe(2);
    expect(updated.current_period_end).toBe("2027-01-13T12:00:00.000Z");
    expect(updated.grace_period_end).toBeNull();
    const consumptions = db["reseller_credit_consumptions"] as unknown as Consumption[];
    expect(consumptions).toHaveLength(1);
    expect(consumptions[0]).toMatchObject({ company_id: updated.id, cycle_number: 2 });
    expect((db["reseller_credit_lots"] as unknown as Lot[])[0]!.remaining_quantity).toBe(1);
  });

  it("active vencida sem saldo: vai para carência de 5 dias, Wi-Fi segue", async () => {
    const { admin, db } = createFakeAdmin({ companies: [company()], lots: [] });
    const summary = await runResellerBillingRenewal(admin, NOW);
    expect(summary.toPastDue).toBe(1);
    const updated = (db["companies"] as unknown as BillingCompanyRow[])[0]!;
    expect(updated.billing_status).toBe("past_due");
    expect(updated.grace_period_end).toBe("2026-12-20T12:00:00.000Z");
    expect(updated.current_cycle).toBe(1);
  });

  it("past_due com carência vencida e sem saldo: suspende", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [company({ billing_status: "past_due", grace_period_end: "2026-12-14T12:00:00.000Z" })],
      lots: [],
    });
    const summary = await runResellerBillingRenewal(admin, NOW);
    expect(summary.suspended).toBe(1);
    expect((db["companies"] as unknown as BillingCompanyRow[])[0]!.billing_status).toBe("suspended");
  });

  it("past_due com carência vigente e sem saldo: continua em carência", async () => {
    const { admin } = createFakeAdmin({
      companies: [company({ billing_status: "past_due", grace_period_end: "2026-12-18T12:00:00.000Z" })],
      lots: [],
    });
    const summary = await runResellerBillingRenewal(admin, NOW);
    expect(summary.stillPastDue).toBe(1);
    expect(summary.suspended).toBe(0);
  });

  it("suspensa com saldo novo: renova sozinha e volta a active", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [company({ billing_status: "suspended", grace_period_end: "2026-12-10T12:00:00.000Z" })],
      lots: [lot()],
    });
    const summary = await runResellerBillingRenewal(admin, NOW);
    expect(summary.renewed).toBe(1);
    const updated = (db["companies"] as unknown as BillingCompanyRow[])[0]!;
    expect(updated.billing_status).toBe("active");
    expect(updated.current_cycle).toBe(2);
    expect(updated.grace_period_end).toBeNull();
  });

  it("active dentro do período: não debita nada", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [company({ current_period_end: "2026-12-20T12:00:00.000Z" })],
      lots: [lot()],
    });
    const summary = await runResellerBillingRenewal(admin, NOW);
    expect(summary.renewed).toBe(0);
    expect(summary.processed).toBe(1);
    expect((db["reseller_credit_lots"] as unknown as Lot[])[0]!.remaining_quantity).toBe(2);
  });

  it("sem período: inicializa com created_at + 30d e registra o ciclo 1", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [company({ current_period_end: null })],
      allocations: [{ company_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", reseller_id: RESELLER, credit_lot_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", unit_type: "matriz", allocated_at: "2026-11-14T12:00:00.000Z" }],
    });
    const summary = await runResellerBillingRenewal(admin, NOW);
    expect(summary.initialized).toBe(1);
    const updated = (db["companies"] as unknown as BillingCompanyRow[])[0]!;
    expect(updated.current_period_end).toBe("2026-12-14T12:00:00.000Z");
    const consumptions = db["reseller_credit_consumptions"] as unknown as Consumption[];
    expect(consumptions).toHaveLength(1);
    expect(consumptions[0]).toMatchObject({ cycle_number: 1 });
  });

  it("débito FIFO: consome o lote que vence primeiro", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [company()],
      lots: [
        lot({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", expires_at: "2027-02-01T12:00:00.000Z", purchased_at: "2026-11-01T12:00:00.000Z", remaining_quantity: 5 }),
        lot({ id: "ffffffff-ffff-4fff-8fff-ffffffffffff", expires_at: "2026-12-20T12:00:00.000Z", purchased_at: "2026-12-01T12:00:00.000Z", remaining_quantity: 1 }),
      ],
    });
    await runResellerBillingRenewal(admin, NOW);
    const lots = db["reseller_credit_lots"] as unknown as Lot[];
    expect(lots.find((l) => l.id === "ffffffff-ffff-4fff-8fff-ffffffffffff")!.remaining_quantity).toBe(0);
    expect(lots.find((l) => l.id === "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")!.remaining_quantity).toBe(5);
  });

  it("uma transição por passada: período 40 dias atrasado avança só 1 ciclo", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [company({ current_period_end: "2026-11-05T12:00:00.000Z" })],
      lots: [lot({ remaining_quantity: 5 })],
    });
    await runResellerBillingRenewal(admin, NOW);
    const updated = (db["companies"] as unknown as BillingCompanyRow[])[0]!;
    expect(updated.current_cycle).toBe(2);
    expect(updated.current_period_end).toBe("2026-12-05T12:00:00.000Z");
    expect((db["reseller_credit_consumptions"] as unknown as Consumption[])).toHaveLength(1);
  });

  it("cron e webhook concorrentes no mesmo ciclo: só 1 débito", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [company()],
      lots: [lot({ remaining_quantity: 1 })],
    });
    const [cron, webhook] = await Promise.all([
      runResellerBillingRenewal(admin, NOW),
      renewDueCompaniesForReseller(admin, RESELLER, NOW),
    ]);
    expect(cron.renewed + webhook.renewed).toBe(2);
    expect((db["reseller_credit_consumptions"] as unknown as Consumption[])).toHaveLength(1);
    expect((db["reseller_credit_lots"] as unknown as Lot[])[0]!.remaining_quantity).toBe(0);
    expect((db["companies"] as unknown as BillingCompanyRow[])[0]!.current_cycle).toBe(2);
  });

  it("sem a migration: no-op, available false, nada é processado", async () => {
    const { admin } = createFakeAdmin({ companies: [company()], missingSchema: true });
    const summary = await runResellerBillingRenewal(admin, NOW);
    expect(summary.available).toBe(false);
    expect(summary.reason).toBe("migration_not_applied");
    expect(summary.processed).toBe(0);
  });

  it("webhook só renova as empresas daquela revenda", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [
        company(),
        company({ id: "99999999-9999-4999-8999-999999999999", reseller_id: OTHER_RESELLER }),
      ],
      lots: [lot(), lot({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab", reseller_id: OTHER_RESELLER })],
    });
    const summary = await renewDueCompaniesForReseller(admin, RESELLER, NOW);
    expect(summary.renewed).toBe(1);
    const companies = db["companies"] as unknown as BillingCompanyRow[];
    expect(companies.find((c) => c.reseller_id === OTHER_RESELLER)!.current_cycle).toBe(1);
  });

  it("processCompanyBilling direto: past_due com saldo renova antes de suspender", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [company({ billing_status: "past_due", grace_period_end: "2026-12-14T12:00:00.000Z" })],
      lots: [lot()],
    });
    const transition = await processCompanyBilling(admin, (db["companies"] as unknown as BillingCompanyRow[])[0]!, NOW);
    expect(transition).toBe("renewed");
  });
});

describe("renewResellerCompanyNow (Renovar agora)", () => {
  it("renova empresa em carência", async () => {
    const { admin, db } = createFakeAdmin({
      companies: [company({ billing_status: "past_due", grace_period_end: "2026-12-18T12:00:00.000Z" })],
      lots: [lot()],
    });
    const result = await renewResellerCompanyNow(
      admin,
      { companyId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", resellerId: RESELLER },
      NOW,
    );
    expect(result.renewed).toBe(true);
    expect(result.nextPeriodEnd).toBe("2027-01-13T12:00:00.000Z");
  });

  it("empresa em dia: recusa com mensagem simples", async () => {
    const { admin } = createFakeAdmin({
      companies: [company({ billing_status: "active", current_period_end: "2026-12-20T12:00:00.000Z" })],
      lots: [lot()],
    });
    await expect(
      renewResellerCompanyNow(admin, { companyId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", resellerId: RESELLER }, NOW),
    ).rejects.toThrowError("A empresa já está com o ciclo em dia.");
  });

  it("sem saldo: recusa pedindo compra de créditos", async () => {
    const { admin } = createFakeAdmin({
      companies: [company({ billing_status: "suspended", grace_period_end: "2026-12-10T12:00:00.000Z" })],
      lots: [],
    });
    await expect(
      renewResellerCompanyNow(admin, { companyId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", resellerId: RESELLER }, NOW),
    ).rejects.toThrowError("Sem créditos disponíveis");
  });

  it("empresa de outra revenda: sem permissão", async () => {
    const { admin } = createFakeAdmin({
      companies: [company({ billing_status: "past_due", grace_period_end: "2026-12-18T12:00:00.000Z" })],
      lots: [lot()],
    });
    await expect(
      renewResellerCompanyNow(admin, { companyId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", resellerId: OTHER_RESELLER }, NOW),
    ).rejects.toThrowError("Sem permissão");
  });
});
