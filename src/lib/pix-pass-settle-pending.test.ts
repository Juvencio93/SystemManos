/**
 * Caixa Extra — confirmação automática (PR #267), Fase 1 (A4/A5) e
 * Fase 3, item 17 (M5/M6/M7/M10/M12).
 *
 * Cobre `settlePendingPixPasses`: a passada do cron confere os passes
 * `pending` criados há no máximo 24 h (lote de 5), dá baixa nos pagos,
 * ignora os ainda não pagos e não trava quando um passe falha; re-confere
 * os passes `paid` recentes para detectar estorno; e expira o pendente
 * com QR morto há mais de 2 h que o PSP confirmou não pago (sweep).
 * A verificação é injetada (o `admin` é falso, em memória) — nenhum teste
 * toca na rede nem no banco real.
 */

import { describe, expect, it, vi } from "vitest";

import {
  findRecentPendingPixPassForMac,
  findRecentPendingPixPassesForMac,
  settlePendingPixPasses,
  type PixPassRow,
  type SettlePixPassOutcome,
} from "./pix-pass.server";

function passRow(overrides: Partial<PixPassRow> = {}): PixPassRow {
  return {
    id: "pass-1",
    company_id: "company-1",
    branch_id: "branch-1",
    plan_id: "plan-1",
    plan_name: "Help-Me!",
    duration_minutes: 30,
    download_kbps: 10000,
    upload_kbps: 5000,
    amount_cents: 400,
    psp_provider: "lynxpix",
    psp_payment_id: "chg_1",
    txid: "MT00ABCDEF1234567890ABCDEF12",
    last_psp_sync_at: null,
    pix_payload: "pix-payload",
    pix_qr_image: null,
    status: "pending",
    mac_address: "AA:BB:CC:DD:EE:FF",
    ip_address: null,
    device_type: "android",
    rescue_code: null,
    rescue_code_used_at: null,
    grace_granted_at: null,
    grace_count: 0,
    qr_expires_at: null,
    paid_at: null,
    expires_at: null,
    refunded_at: null,
    settled_by: null,
    created_at: "2026-12-06T10:49:17.000Z",
    ...overrides,
  };
}

class FakePassesQuery {
  private readonly rows: PixPassRow[];
  private readonly filters: Array<(row: PixPassRow) => boolean> = [];
  private limitCount = 20;
  private patch: Partial<PixPassRow> | null = null;

  constructor(rows: PixPassRow[]) {
    this.rows = rows;
  }

  select(_cols: string): this {
    return this;
  }

  eq(col: string, value: unknown): this {
    this.filters.push((row) => (row as unknown as Record<string, unknown>)[col] === value);
    return this;
  }

  gte(col: string, value: string): this {
    this.filters.push(
      (row) => String((row as unknown as Record<string, unknown>)[col] ?? "") >= value,
    );
    return this;
  }

  gt(col: string, value: string): this {
    this.filters.push(
      (row) => String((row as unknown as Record<string, unknown>)[col] ?? "") > value,
    );
    return this;
  }

  in(col: string, values: unknown[]): this {
    this.filters.push((row) =>
      values.includes((row as unknown as Record<string, unknown>)[col]),
    );
    return this;
  }

  update(patch: Partial<PixPassRow>): this {
    this.patch = patch;
    return this;
  }

  order(_col: string, _opts: { ascending: boolean }): this {
    return this;
  }

  limit(n: number): this {
    this.limitCount = n;
    return this;
  }

  then<TResult1 = { data: PixPassRow[]; error: null }, TResult2 = never>(
    onfulfilled?:
      | ((value: { data: PixPassRow[]; error: null }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    const matched = this.rows.filter((row) => this.filters.every((f) => f(row)));
    if (this.patch) {
      for (const row of matched) Object.assign(row, this.patch);
      return Promise.resolve({ data: matched, error: null }).then(onfulfilled, onrejected);
    }
    return Promise.resolve({ data: matched.slice(0, this.limitCount), error: null }).then(
      onfulfilled,
      onrejected,
    );
  }
}

function makeFakeAdmin(rows: PixPassRow[]) {
  return {
    _rows: rows,
    from(table: string) {
      if (table !== "wifi_paid_passes") throw new Error(`unexpected table ${table}`);
      return new FakePassesQuery(rows);
    },
  };
}

describe("findRecentPendingPixPassForMac", () => {
  it("devolve o pendente recente do MAC e ignora o antigo", async () => {
    const recent = passRow({ id: "pass-recent", created_at: "2026-12-06T10:49:17.000Z" });
    const calls: Array<[string, unknown]> = [];
    const admin = {
      from(table: string) {
        if (table !== "wifi_paid_passes") throw new Error(`unexpected table ${table}`);
        const query = {
          select: () => query,
          eq: (col: string, value: unknown) => {
            calls.push([col, value]);
            return query;
          },
          gte: (col: string, value: string) => {
            calls.push([col, value]);
            return query;
          },
          order: () => query,
          limit: () => query,
          then(resolve: (value: { data: unknown; error: unknown }) => unknown) {
            return Promise.resolve({ data: [recent], error: null }).then(resolve);
          },
        };
        return query;
      },
    };
    const found = await findRecentPendingPixPassForMac(
      admin as never,
      { companyId: "company-1", branchId: "branch-1" },
      "AA:BB:CC:DD:EE:FF",
      new Date("2026-12-06T10:50:00.000Z"),
    );
    expect(found?.id).toBe("pass-recent");
    // Janela de 2 h: criado às 10:49, consulta às 10:50 → since = 08:50.
    expect(calls).toContainEqual(["company_id", "company-1"]);
    expect(calls).toContainEqual(["branch_id", "branch-1"]);
    expect(calls).toContainEqual(["created_at", "2026-12-06T08:50:00.000Z"]);
    expect(calls).toContainEqual(["status", "pending"]);
  });
});

describe("findRecentPendingPixPassesForMac (Fase 3 — M5)", () => {
  it("devolve todos os pendentes recentes do MAC (a reconexão verifica cada um)", async () => {
    const rows = [
      passRow({ id: "pass-new", txid: "MT00ABCDEF1234567890ABCDEF21" }),
      passRow({ id: "pass-old", txid: "MT00ABCDEF1234567890ABCDEF20" }),
    ];
    const admin = {
      from(table: string) {
        if (table !== "wifi_paid_passes") throw new Error(`unexpected table ${table}`);
        const query = {
          select: () => query,
          eq: () => query,
          gte: () => query,
          order: () => query,
          limit: () => query,
          then(resolve: (value: { data: unknown; error: unknown }) => unknown) {
            return Promise.resolve({ data: rows, error: null }).then(resolve);
          },
        };
        return query;
      },
    };
    const found = await findRecentPendingPixPassesForMac(
      admin as never,
      { companyId: "company-1", branchId: "branch-1" },
      "AA:BB:CC:DD:EE:FF",
      new Date("2026-12-06T10:50:00.000Z"),
    );
    expect(found.map((pass) => pass.id)).toEqual(["pass-new", "pass-old"]);
    // O singular continua sendo o mais novo (compatível com quem já usava).
    expect(found[0]?.id).toBe("pass-new");
  });
});

describe("settlePendingPixPasses", () => {
  it("dá baixa no pago e ignora o ainda não pago", async () => {
    const admin = makeFakeAdmin([
      passRow({ id: "pass-paid", txid: "MT00ABCDEF1234567890ABCDEF11" }),
      passRow({ id: "pass-waiting", txid: "MT00ABCDEF1234567890ABCDEF22" }),
    ]);
    const verify = vi.fn(async (_admin: unknown, pass: PixPassRow) => {
      if (pass.id === "pass-paid") {
        return { outcome: "applied", expiresAt: "2026-12-06T11:20:00.000Z" } as SettlePixPassOutcome;
      }
      return { outcome: "not_verified", reason: "not_paid" } as SettlePixPassOutcome;
    });
    const summary = await settlePendingPixPasses(admin as never, { verify: verify as never });
    expect(summary).toEqual({
      checked: 2,
      settled: 1,
      refunded: 0,
      stillPending: 1,
      expired: 0,
      errors: 0,
      stillPendingDetails: [{ txid: "MT00ABCDEF1234567890ABCDEF22", reason: "not_paid" }],
    });
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it("conta duplicado como baixado e estorno como estornado", async () => {
    const admin = makeFakeAdmin([
      passRow({ id: "pass-dup", txid: "MT00ABCDEF1234567890ABCDEF33" }),
      passRow({ id: "pass-refunded", txid: "MT00ABCDEF1234567890ABCDEF44" }),
    ]);
    const verify = vi.fn(async (_admin: unknown, pass: PixPassRow) => {
      if (pass.id === "pass-dup") return { outcome: "duplicate" } as SettlePixPassOutcome;
      return { outcome: "refunded" } as SettlePixPassOutcome;
    });
    const summary = await settlePendingPixPasses(admin as never, { verify: verify as never });
    expect(summary.settled).toBe(1);
    expect(summary.refunded).toBe(1);
    expect(summary.stillPending).toBe(0);
  });

  it("falha de um passe não trava os outros", async () => {
    const admin = makeFakeAdmin([
      passRow({ id: "pass-boom", txid: "MT00ABCDEF1234567890ABCDEF55" }),
      passRow({ id: "pass-ok", txid: "MT00ABCDEF1234567890ABCDEF66" }),
    ]);
    const verify = vi.fn(async (_admin: unknown, pass: PixPassRow) => {
      if (pass.id === "pass-boom") throw new Error("PSP fora");
      return { outcome: "applied", expiresAt: null } as SettlePixPassOutcome;
    });
    const summary = await settlePendingPixPasses(admin as never, { verify: verify as never });
    expect(summary).toEqual({
      checked: 2,
      settled: 1,
      refunded: 0,
      stillPending: 1,
      expired: 0,
      errors: 1,
      stillPendingDetails: [{ txid: "MT00ABCDEF1234567890ABCDEF55", reason: "error" }],
    });
  });

  it("sem pendentes, não verifica nada", async () => {
    const admin = makeFakeAdmin([]);
    const verify = vi.fn();
    const summary = await settlePendingPixPasses(admin as never, { verify: verify as never });
    expect(summary).toEqual({
      checked: 0,
      settled: 0,
      refunded: 0,
      stillPending: 0,
      expired: 0,
      errors: 0,
      stillPendingDetails: [],
    });
    expect(verify).not.toHaveBeenCalled();
  });

  it("Fase 3 (M6): o lote padrão é 5 por passada — 7 pendentes, só 5 verificados", async () => {
    const admin = makeFakeAdmin(
      Array.from({ length: 7 }, (_, i) =>
        passRow({ id: `pass-${i}`, txid: `MT00ABCDEF1234567890ABCDE${i}` }),
      ),
    );
    const verify = vi.fn(async () => ({ outcome: "applied", expiresAt: null }) as SettlePixPassOutcome);
    const summary = await settlePendingPixPasses(admin as never, { verify: verify as never });
    expect(summary.checked).toBe(5);
    expect(summary.settled).toBe(5);
    expect(verify).toHaveBeenCalledTimes(5);
  });
});

describe("settlePendingPixPasses — Fase 1 (A4/A5)", () => {
  it("janela de 24 h: pendente de 23 h atrás é conferido; de 25 h, não", async () => {
    const now = new Date("2026-12-06T12:00:00.000Z");
    const admin = makeFakeAdmin([
      passRow({
        id: "pass-23h",
        txid: "MT00ABCDEF1234567890ABCDEF71",
        created_at: "2026-12-05T13:00:00.000Z",
        qr_expires_at: "2026-12-05T13:10:00.000Z",
      }),
      passRow({
        id: "pass-25h",
        txid: "MT00ABCDEF1234567890ABCDEF72",
        created_at: "2026-12-05T11:00:00.000Z",
        qr_expires_at: "2026-12-05T11:10:00.000Z",
      }),
    ]);
    const verify = vi.fn(async (_admin: unknown, _pass: PixPassRow) => {
      return { outcome: "not_verified", reason: "not_paid" } as SettlePixPassOutcome;
    });
    const summary = await settlePendingPixPasses(admin as never, {
      now,
      verify: verify as never,
    });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0]?.[1]?.id).toBe("pass-23h");
    // O de 23 h tem QR morto há mais de 2 h e "not_paid" → sweep expira.
    expect(summary.expired).toBe(1);
    expect(summary.stillPending).toBe(1);
  });

  it("passada de estorno: pago recente estornado no PSP é baixado", async () => {
    const now = new Date("2026-12-06T12:00:00.000Z");
    const admin = makeFakeAdmin([
      passRow({
        id: "pass-paid",
        txid: "MT00ABCDEF1234567890ABCDEF73",
        status: "paid",
        paid_at: "2026-12-06T11:00:00.000Z",
        expires_at: "2026-12-06T12:30:00.000Z",
      }),
    ]);
    const verify = vi.fn();
    const verifyRefund = vi.fn(async () => {
      return { outcome: "refunded" } as unknown as never;
    });
    const summary = await settlePendingPixPasses(admin as never, {
      now,
      verify: verify as never,
      verifyRefund: verifyRefund as never,
    });
    expect(verify).not.toHaveBeenCalled();
    expect(verifyRefund).toHaveBeenCalledTimes(1);
    expect(summary).toEqual({
      checked: 1,
      settled: 0,
      refunded: 1,
      stillPending: 0,
      expired: 0,
      errors: 0,
      stillPendingDetails: [],
    });
  });

  it("pago não estornado não conta como pendente nem como erro", async () => {
    const now = new Date("2026-12-06T12:00:00.000Z");
    const admin = makeFakeAdmin([
      passRow({
        id: "pass-paid-ok",
        txid: "MT00ABCDEF1234567890ABCDEF74",
        status: "paid",
        paid_at: "2026-12-06T11:00:00.000Z",
        expires_at: "2026-12-06T12:30:00.000Z",
      }),
    ]);
    const verifyRefund = vi.fn(async () => {
      return { outcome: "not_verified", reason: "not_refunded" } as unknown as never;
    });
    const summary = await settlePendingPixPasses(admin as never, {
      now,
      verify: vi.fn() as never,
      verifyRefund: verifyRefund as never,
    });
    expect(summary).toEqual({
      checked: 1,
      settled: 0,
      refunded: 0,
      stillPending: 0,
      expired: 0,
      errors: 0,
      stillPendingDetails: [],
    });
  });

  it("sweep: só expira o não pago com QR morto há mais de 2 h", async () => {
    const now = new Date("2026-12-06T12:00:00.000Z");
    const admin = makeFakeAdmin([
      passRow({
        id: "pass-dead",
        txid: "MT00ABCDEF1234567890ABCDEF75",
        created_at: "2026-12-06T08:00:00.000Z",
        qr_expires_at: "2026-12-06T08:10:00.000Z",
      }),
      passRow({
        id: "pass-psp-down",
        txid: "MT00ABCDEF1234567890ABCDEF76",
        created_at: "2026-12-06T08:00:00.000Z",
        qr_expires_at: "2026-12-06T08:10:00.000Z",
      }),
      passRow({
        id: "pass-qr-alive",
        txid: "MT00ABCDEF1234567890ABCDEF77",
        created_at: "2026-12-06T11:55:00.000Z",
        qr_expires_at: "2026-12-06T12:05:00.000Z",
      }),
    ]);
    const verify = vi.fn(async (_admin: unknown, pass: PixPassRow) => {
      if (pass.id === "pass-psp-down") {
        return { outcome: "not_verified", reason: "psp_unavailable" } as SettlePixPassOutcome;
      }
      return { outcome: "not_verified", reason: "not_paid" } as SettlePixPassOutcome;
    });
    const summary = await settlePendingPixPasses(admin as never, {
      now,
      verify: verify as never,
    });
    expect(summary.expired).toBe(1);
    expect(admin._rows.find((row) => row.id === "pass-dead")?.status).toBe("expired");
    // Falha de PSP não expira (o pagamento pode ter acontecido).
    expect(admin._rows.find((row) => row.id === "pass-psp-down")?.status).toBe("pending");
    // QR vivo não expira.
    expect(admin._rows.find((row) => row.id === "pass-qr-alive")?.status).toBe("pending");
  });
});
