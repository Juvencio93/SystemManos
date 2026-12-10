import { beforeEach, describe, expect, it } from "vitest";

// A oferta (modo/horário/planos) NÃO pode ficar travada atrás do Recebimento
// Pix: o dono monta tudo antes de configurar o PSP, e a cobrança só libera
// quando o PSP estiver validado e ativo.
//
// Os testes chamam os helpers de escrita direto (`upsertPixConfigMode` /
// `insertPaidPlan`) com um fake do Supabase em memória. As server functions
// (`setPaidMode` / `createPaidPlan`) são só casca fina sobre eles (escopo +
// permissão) e não dá para invocá-las aqui: o `createServerFn` exige o
// contexto de runtime do TanStack Start.

import {
  insertPaidPlan,
  parseOrFriendlyError,
  savePixConfigSchema,
  upsertPixConfigMode,
} from "./caixa-extra.functions";
import { assertPlanAmountForBranch } from "./pix-pass.server";

const COMPANY_ID = "00000000-0000-4000-8000-000000000001";
const BRANCH_ID = "00000000-0000-4000-8000-000000000002";

type Row = Record<string, unknown>;
type Scope = {
  companyId: string;
  branchId: string | null;
  role: "matriz";
  billingUnit: { companyId: string; branchId: string; isHeadquarters: boolean } | null;
};

const SCOPE: Scope = {
  companyId: COMPANY_ID,
  branchId: BRANCH_ID,
  role: "matriz",
  billingUnit: { companyId: COMPANY_ID, branchId: BRANCH_ID, isHeadquarters: true },
};

const UNIT = { companyId: COMPANY_ID, branchId: BRANCH_ID };

// Builder mínimo do Supabase: só o que os helpers do Caixa Extra usam
// (select/eq/is/neq/insert/update/maybeSingle/single + await).
class FakeQuery {
  private rows: Row[];
  private op: "select" | "insert" | "update" = "select";
  private payload: Row | null = null;
  private singleMode: "maybe" | "single" | null = null;

  constructor(private table: Row[]) {
    this.rows = [...table];
  }

  select() {
    return this;
  }

  eq(col: string, value: unknown) {
    this.rows = this.rows.filter((row) => row[col] === value);
    return this;
  }

  is(col: string, value: unknown) {
    this.rows = this.rows.filter((row) => row[col] === value);
    return this;
  }

  neq(col: string, value: unknown) {
    this.rows = this.rows.filter((row) => row[col] !== value);
    return this;
  }

  in(col: string, values: unknown[]) {
    this.rows = this.rows.filter((row) => values.includes(row[col]));
    return this;
  }

  order() {
    return this;
  }

  insert(row: Row) {
    const created: Row = { id: `fake-${this.table.length + 1}`, ...row };
    this.table.push(created);
    this.rows = [created];
    this.op = "insert";
    return this;
  }

  update(patch: Row) {
    this.payload = patch;
    this.op = "update";
    return this;
  }

  maybeSingle() {
    this.singleMode = "maybe";
    return this;
  }

  single() {
    this.singleMode = "single";
    return this;
  }

  then(
    resolve: (value: { data: unknown; error: unknown }) => void,
    reject: (reason: unknown) => void,
  ) {
    try {
      if (this.op === "update" && this.payload) {
        for (const row of this.rows) Object.assign(row, this.payload);
      }
      if (this.singleMode) {
        const data = this.rows[0] ?? null;
        resolve({
          data,
          error: this.singleMode === "single" && !data ? { message: "No rows" } : null,
        });
        return;
      }
      resolve({ data: this.rows, error: null });
    } catch (error) {
      reject(error);
    }
  }
}

const db: { branch_pix_configs: Row[]; wifi_paid_plans: Row[] } & Record<string, Row[]> = {
  branch_pix_configs: [],
  wifi_paid_plans: [],
};

const fakeAdmin = {
  from: (table: string) => new FakeQuery(db[table] ?? (db[table] = [])),
};

beforeEach(() => {
  db.branch_pix_configs.length = 0;
  db.wifi_paid_plans.length = 0;
});

describe("upsertPixConfigMode sem Recebimento Pix configurado", () => {
  it("cria a linha da filial em pending, sem PSP, e grava modo + horário", async () => {
    const row = await upsertPixConfigMode(fakeAdmin, SCOPE, {
      manualOverride: true,
      autoSchedule: { mon: { open: "08:00", close: "18:00" } },
    });

    expect(row["manual_override"]).toBe(true);
    expect(row["auto_schedule"]).toEqual({ mon: { open: "08:00", close: "18:00" } });
    expect(row["status"]).toBe("pending");
    expect(row["psp_provider"]).toBeNull();
    expect(db.branch_pix_configs).toHaveLength(1);
  });

  it("com config existente, atualiza a linha sem criar outra", async () => {
    db.branch_pix_configs.push({
      id: "fake-1",
      company_id: COMPANY_ID,
      branch_id: BRANCH_ID,
      psp_provider: null,
      status: "pending",
      manual_override: false,
      auto_schedule: null,
      timezone: "America/Sao_Paulo",
    });

    const row = await upsertPixConfigMode(fakeAdmin, SCOPE, {
      manualOverride: false,
      autoSchedule: { tue: { open: "09:00", close: "17:00" } },
    });

    expect(row["manual_override"]).toBe(false);
    expect(db.branch_pix_configs).toHaveLength(1);
    expect(db.branch_pix_configs[0]!["manual_override"]).toBe(false);
    expect(db.branch_pix_configs[0]!["auto_schedule"]).toEqual({
      tue: { open: "09:00", close: "17:00" },
    });
  });
});

describe("insertPaidPlan sem Recebimento Pix configurado", () => {
  it("cria o plano — a oferta não depende do PSP", async () => {
    const plan = await insertPaidPlan(fakeAdmin, SCOPE, {
      name: "1 hora",
      durationMinutes: 60,
      amountCents: 500,
      downloadKbps: null,
      uploadKbps: null,
    });

    expect(plan["name"]).toBe("1 hora");
    expect(db.wifi_paid_plans).toHaveLength(1);
    expect(db.branch_pix_configs).toHaveLength(0);
  });
});

describe("assertPlanAmountForBranch com LynxPix ativa (Fase 3 — M11)", () => {
  beforeEach(() => {
    db.branch_pix_configs.push({
      id: "fake-1",
      company_id: COMPANY_ID,
      branch_id: BRANCH_ID,
      psp_provider: "lynxpix",
      status: "active",
    });
  });

  it("plano de R$ 1,00 é recusado na hora de salvar, não só no QR", async () => {
    await expect(
      assertPlanAmountForBranch(fakeAdmin, UNIT, 100),
    ).rejects.toThrow("2,00");
  });

  it("plano de R$ 2,00 (o mínimo) passa", async () => {
    await expect(
      assertPlanAmountForBranch(fakeAdmin, UNIT, 200),
    ).resolves.toBeUndefined();
  });

  it("sem config de recebimento, nada a validar", async () => {
    db.branch_pix_configs.length = 0;
    await expect(
      assertPlanAmountForBranch(fakeAdmin, UNIT, 100),
    ).resolves.toBeUndefined();
  });
});

describe("trava que continua valendo", () => {
  it("salvar config sem chave Pix continua dando só 'Informe a chave Pix.'", () => {
    try {
      parseOrFriendlyError(savePixConfigSchema, {
        kind: "branch",
        targetId: BRANCH_ID,
        provider: "asaas",
        pixKey: "",
        pixKeyType: "random",
        manualOverride: false,
      });
    } catch (error) {
      expect((error as Error).message).toBe("Informe a chave Pix.");
      expect((error as Error).message).not.toContain("[{");
      return;
    }
    throw new Error("esperava erro de validação, mas não houve erro");
  });
});
