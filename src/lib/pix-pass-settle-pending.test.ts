/**
 * Caixa Extra — confirmação automática (PR #267).
 *
 * Cobre `settlePendingPixPasses`: a passada do cron confere os passes
 * `pending` criados há no máximo 2 h (lote de 20), dá baixa nos pagos,
 * ignora os ainda não pagos e não trava quando um passe falha. A
 * verificação é injetada (o `admin` é falso, em memória) — nenhum teste
 * toca na rede nem no banco real.
 */

import { describe, expect, it, vi } from "vitest";

import {
  findRecentPendingPixPassForMac,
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
    created_at: "2026-12-06T10:49:17.000Z",
    ...overrides,
  };
}

class FakePassesQuery {
  private readonly rows: PixPassRow[];
  private limitCount = 20;

  constructor(rows: PixPassRow[]) {
    this.rows = rows;
  }

  select(_cols: string): this {
    return this;
  }

  eq(_col: string, _value: unknown): this {
    return this;
  }

  gte(_col: string, _value: string): this {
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
    return Promise.resolve({ data: this.rows.slice(0, this.limitCount), error: null }).then(
      onfulfilled,
      onrejected,
    );
  }
}

function makeFakeAdmin(rows: PixPassRow[]) {
  return {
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
          maybeSingle: async () => ({ data: recent, error: null }),
        };
        return query;
      },
    };
    const found = await findRecentPendingPixPassForMac(
      admin as never,
      "branch-1",
      "AA:BB:CC:DD:EE:FF",
      new Date("2026-12-06T10:50:00.000Z"),
    );
    expect(found?.id).toBe("pass-recent");
    // Janela de 2 h: criado às 10:49, consulta às 10:50 → since = 08:50.
    expect(calls).toContainEqual(["created_at", "2026-12-06T08:50:00.000Z"]);
    expect(calls).toContainEqual(["status", "pending"]);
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
      errors: 0,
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
      errors: 1,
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
      errors: 0,
    });
    expect(verify).not.toHaveBeenCalled();
  });
});
