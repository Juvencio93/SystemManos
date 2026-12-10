/**
 * Caixa Extra — confirmação por PSP (ordem do dono, 06/12): a confirmação
 * tem que funcionar independente do PSP configurado. Cobre os guards de
 * salvamento (troca de PSP órfã, documento Asaas, token de testes do
 * Mercado Pago) e o alerta de vendas presas (`findStuckPendingPixPasses`).
 * O `admin` é falso, em memória — nenhum teste toca na rede nem no banco.
 */

import { describe, expect, it } from "vitest";

import {
  assertAsaasCompanyDocument,
  assertMercadoPagoProductionMode,
  assertNoPendingPassesOnPspSwitch,
} from "./caixa-extra.functions";
import { findStuckPendingPixPasses, type BranchPixConfigRow } from "./pix-pass.server";
import { pixPspShortLabel } from "./pix-psp";

type Row = Record<string, unknown>;

class FakeQuery {
  private rows: Row[];
  private filters: Array<(row: Row) => boolean> = [];
  private limitCount = 1000;

  constructor(rows: Row[]) {
    this.rows = rows;
  }

  select(_cols: string): this {
    return this;
  }

  eq(col: string, value: unknown): this {
    this.filters.push((row) => row[col] === value);
    return this;
  }

  gte(col: string, value: string): this {
    this.filters.push((row) => String(row[col] ?? "") >= value);
    return this;
  }

  order(_col: string, _opts: { ascending: boolean }): this {
    return this;
  }

  limit(n: number): this {
    this.limitCount = n;
    return this;
  }

  async maybeSingle(): Promise<{ data: Row | null; error: null }> {
    const matched = this.rows.filter((row) => this.filters.every((f) => f(row)));
    return { data: matched[0] ?? null, error: null };
  }

  then<TResult1 = { data: Row[]; error: null }, TResult2 = never>(
    onfulfilled?:
      | ((value: { data: Row[]; error: null }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    const matched = this.rows
      .filter((row) => this.filters.every((f) => f(row)))
      .slice(0, this.limitCount);
    return Promise.resolve({ data: matched, error: null }).then(onfulfilled, onrejected);
  }
}

function fakeAdmin(tables: Record<string, Row[]>): any {
  return {
    from(table: string) {
      return new FakeQuery(tables[table] ?? []);
    },
  };
}

const SCOPE = {
  companyId: "company-1",
  branchId: "branch-1",
  role: "matriz" as const,
  billingUnit: { companyId: "company-1", branchId: "branch-1", isHeadquarters: true },
};

const UNIT = { companyId: "company-1", branchId: "branch-1" };

function configRow(overrides: Partial<BranchPixConfigRow> = {}): BranchPixConfigRow {
  return {
    id: "config-1",
    company_id: "company-1",
    branch_id: "branch-1",
    psp_provider: "asaas",
    access_token_encrypted: "token-asaas",
    webhook_token_encrypted: null,
    lynxpix_webhook_secret_encrypted: null,
    pix_key: null,
    status: "active",
    ...overrides,
  };
}

function hoursAgoIso(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

describe("pixPspShortLabel", () => {
  it("rotula os 4 PSPs e o caso sem provedor", () => {
    expect(pixPspShortLabel("asaas")).toBe("Asaas");
    expect(pixPspShortLabel("mercadopago")).toBe("Mercado Pago");
    expect(pixPspShortLabel("lynxpix")).toBe("LynxPix");
    expect(pixPspShortLabel("efi")).toBe("EFI Bank");
    expect(pixPspShortLabel(null)).toBe("o recebimento");
  });
});

describe("GAP 3 — assertMercadoPagoProductionMode", () => {
  it("rejeita token TEST- com mensagem leiga", () => {
    expect(() => assertMercadoPagoProductionMode("mercadopago", "TEST-123456")).toThrow(
      /testes/,
    );
    expect(() => assertMercadoPagoProductionMode("mercadopago", "TEST-123456")).toThrow(
      /APP_USR-/,
    );
  });

  it("aceita token de produção e não vale para outros PSPs", () => {
    expect(() =>
      assertMercadoPagoProductionMode("mercadopago", "APP_USR-123456"),
    ).not.toThrow();
    expect(() => assertMercadoPagoProductionMode("asaas", "TEST-123456")).not.toThrow();
    expect(() => assertMercadoPagoProductionMode("lynxpix", "TEST-123456")).not.toThrow();
  });
});

describe("GAP 2 — assertAsaasCompanyDocument", () => {
  it("aceita documento da filial", async () => {
    const admin = fakeAdmin({
      branches: [{ id: "branch-1", document: "12.345.678/0001-90" }],
      companies: [{ id: "company-1", document: null }],
    });
    await expect(assertAsaasCompanyDocument(admin, SCOPE)).resolves.toBeUndefined();
  });

  it("aceita documento da empresa quando a filial não tem", async () => {
    const admin = fakeAdmin({
      branches: [{ id: "branch-1", document: null }],
      companies: [{ id: "company-1", document: "12345678901" }],
    });
    await expect(assertAsaasCompanyDocument(admin, SCOPE)).resolves.toBeUndefined();
  });

  it("recusa sem documento em nenhum dos dois, dizendo onde cadastrar", async () => {
    const admin = fakeAdmin({
      branches: [{ id: "branch-1", document: null }],
      companies: [{ id: "company-1", document: null }],
    });
    await expect(assertAsaasCompanyDocument(admin, SCOPE)).rejects.toThrow(
      /documento da empresa/,
    );
    await expect(assertAsaasCompanyDocument(admin, SCOPE)).rejects.toThrow(
      /cadastro da empresa/,
    );
  });

  it("documento só com formatação não vale", async () => {
    const admin = fakeAdmin({
      branches: [{ id: "branch-1", document: "--.--.--/----" }],
      companies: [{ id: "company-1", document: "" }],
    });
    await expect(assertAsaasCompanyDocument(admin, SCOPE)).rejects.toThrow(
      /documento da empresa/,
    );
  });
});

describe("GAP 1a — assertNoPendingPassesOnPspSwitch", () => {
  it("bloqueia a troca com venda aguardando do PSP antigo", async () => {
    const admin = fakeAdmin({
      wifi_paid_passes: [
        {
          id: "pass-1",
          company_id: "company-1",
          branch_id: "branch-1",
          status: "pending",
          psp_provider: "asaas",
          created_at: hoursAgoIso(1),
        },
      ],
    });
    await expect(
      assertNoPendingPassesOnPspSwitch(admin, SCOPE, configRow(), "mercadopago"),
    ).rejects.toThrow(/Ainda há 1 venda aguardando/);
    await expect(
      assertNoPendingPassesOnPspSwitch(admin, SCOPE, configRow(), "mercadopago"),
    ).rejects.toThrow(/Asaas/);
  });

  it("conta mais de uma venda aguardando", async () => {
    const admin = fakeAdmin({
      wifi_paid_passes: [1, 2, 3].map((n) => ({
        id: `pass-${n}`,
        company_id: "company-1",
          branch_id: "branch-1",
        status: "pending",
        psp_provider: "asaas",
        created_at: hoursAgoIso(1),
      })),
    });
    await expect(
      assertNoPendingPassesOnPspSwitch(admin, SCOPE, configRow(), "lynxpix"),
    ).rejects.toThrow(/Ainda há 3 vendas aguardando/);
  });

  it("não bloqueia sem troca de PSP, sem pendente ou com passe fora da janela", async () => {
    const admin = fakeAdmin({
      wifi_paid_passes: [
        {
          id: "pass-1",
          company_id: "company-1",
          branch_id: "branch-1",
          status: "pending",
          psp_provider: "asaas",
          created_at: hoursAgoIso(25),
        },
        {
          id: "pass-2",
          company_id: "company-1",
          branch_id: "branch-1",
          status: "pending",
          psp_provider: "mercadopago",
          created_at: hoursAgoIso(1),
        },
      ],
    });
    // Mesmo PSP: não é troca.
    await expect(
      assertNoPendingPassesOnPspSwitch(admin, SCOPE, configRow(), "asaas"),
    ).resolves.toBeUndefined();
    // Passe de 25 h está fora da janela de baixa (24 h) e o pendente
    // restante é do PSP novo, não do antigo.
    await expect(
      assertNoPendingPassesOnPspSwitch(admin, SCOPE, configRow(), "mercadopago"),
    ).resolves.toBeUndefined();
  });

  it("não bloqueia quando a config antiga já está inativa — a troca é a saída", async () => {
    const admin = fakeAdmin({
      wifi_paid_passes: [
        {
          id: "pass-1",
          company_id: "company-1",
          branch_id: "branch-1",
          status: "pending",
          psp_provider: "asaas",
          created_at: hoursAgoIso(1),
        },
      ],
    });
    await expect(
      assertNoPendingPassesOnPspSwitch(
        admin,
        SCOPE,
        configRow({ status: "error" }),
        "mercadopago",
      ),
    ).resolves.toBeUndefined();
  });

  it("não bloqueia sem config existente (primeira configuração)", async () => {
    const admin = fakeAdmin({ wifi_paid_passes: [] });
    await expect(
      assertNoPendingPassesOnPspSwitch(admin, SCOPE, null, "asaas"),
    ).resolves.toBeUndefined();
  });
});

describe("GAP 1b — findStuckPendingPixPasses", () => {
  it("lista só o passe do PSP antigo, com plano, valor e rótulo", async () => {
    const admin = fakeAdmin({
      wifi_paid_passes: [
        {
          txid: "MTF-ASAAS-1",
          plan_name: "Help-Me!",
          amount_cents: 400,
          created_at: hoursAgoIso(1),
          psp_provider: "asaas",
          company_id: "company-1",
          branch_id: "branch-1",
          status: "pending",
        },
        {
          txid: "MTF-LYNX-1",
          plan_name: "Xii Vai Demorar.",
          amount_cents: 600,
          created_at: hoursAgoIso(2),
          psp_provider: "lynxpix",
          company_id: "company-1",
          branch_id: "branch-1",
          status: "pending",
        },
        {
          txid: "MTF-MP-OLD",
          plan_name: "É Rapidinho.",
          amount_cents: 1000,
          created_at: hoursAgoIso(25),
          psp_provider: "mercadopago",
          company_id: "company-1",
          branch_id: "branch-1",
          status: "pending",
        },
      ],
    });
    const stuck = await findStuckPendingPixPasses(admin, UNIT, configRow());
    expect(stuck).toEqual([
      {
        txid: "MTF-LYNX-1",
        planName: "Xii Vai Demorar.",
        amountCents: 600,
        createdAt: expect.any(String),
        oldProvider: "lynxpix",
        oldProviderLabel: "LynxPix",
      },
    ]);
  });

  it("sem config, todo pendente na janela está preso", async () => {
    const admin = fakeAdmin({
      wifi_paid_passes: [
        {
          txid: "MTF-1",
          plan_name: null,
          amount_cents: 400,
          created_at: hoursAgoIso(1),
          psp_provider: "asaas",
          company_id: "company-1",
          branch_id: "branch-1",
          status: "pending",
        },
      ],
    });
    const stuck = await findStuckPendingPixPasses(admin, UNIT, null);
    expect(stuck).toHaveLength(1);
    expect(stuck[0]?.oldProvider).toBe("asaas");
  });

  it("config inativa prende todos os pendentes; config ativa igual não prende nenhum", async () => {
    const admin = fakeAdmin({
      wifi_paid_passes: [
        {
          txid: "MTF-1",
          plan_name: "Help-Me!",
          amount_cents: 400,
          created_at: hoursAgoIso(1),
          psp_provider: "asaas",
          company_id: "company-1",
          branch_id: "branch-1",
          status: "pending",
        },
      ],
    });
    await expect(
      findStuckPendingPixPasses(admin, UNIT, configRow({ status: "error" })),
    ).resolves.toHaveLength(1);
    await expect(
      findStuckPendingPixPasses(admin, UNIT, configRow()),
    ).resolves.toHaveLength(0);
  });
});
