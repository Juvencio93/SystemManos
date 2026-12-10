import { beforeEach, describe, expect, it } from "vitest";

// Planos padrão do Caixa Extra (ordem do Gabriel, 05/12): toda filial que
// ativa/configura o Pix pela primeira vez já nasce com esses 3, sem
// cadastrar na mão. Filial com planos não é alterada; semear 2x não
// duplica.
//
// Os testes chamam `seedDefaultPaidPlans` direto com um fake do Supabase
// em memória (mesmo padrão de `caixa-extra-mode.test.ts`). As server
// functions (`saveBranchPixConfig` / `setPaidMode`) só chamam o helper
// best-effort depois de salvar.

import { seedDefaultPaidPlans } from "./caixa-extra.functions";
import { DEFAULT_PAID_PLANS } from "./pix-default-plans";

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

// Builder mínimo do Supabase: só o que o seed usa (select/eq/insert/
// maybeSingle/single + await), com a unicidade real da tabela
// (company_id, branch_id, name) aplicada no insert.
class FakeQuery {
  private rows: Row[];
  private op: "select" | "insert" | "update" = "select";
  private payload: Row | null = null;
  private singleMode: "maybe" | "single" | null = null;
  private insertError: { code: string; message: string } | null = null;

  constructor(
    private table: Row[],
    private race: { failUniqueOnce: boolean } = { failUniqueOnce: false },
  ) {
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

  order() {
    return this;
  }

  insert(row: Row) {
    if (this.race.failUniqueOnce) {
      this.race.failUniqueOnce = false;
      this.insertError = {
        code: "23505",
        message:
          'duplicate key value violates unique constraint "wifi_paid_plans_company_id_branch_id_name_key"',
      };
      this.rows = [];
      this.op = "insert";
      return this;
    }
    const duplicate = this.table.some(
      (existing) =>
        existing["company_id"] === row["company_id"] &&
        existing["branch_id"] === row["branch_id"] &&
        existing["name"] === row["name"],
    );
    if (duplicate) {
      this.insertError = {
        code: "23505",
        message:
          'duplicate key value violates unique constraint "wifi_paid_plans_company_id_branch_id_name_key"',
      };
      this.rows = [];
      this.op = "insert";
      return this;
    }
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
      if (this.insertError) {
        resolve({ data: null, error: this.insertError });
        return;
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

const race = { failUniqueOnce: false };

const fakeAdmin = {
  from: (table: string) => new FakeQuery(db[table] ?? (db[table] = []), race),
};

beforeEach(() => {
  db.branch_pix_configs.length = 0;
  db.wifi_paid_plans.length = 0;
  race.failUniqueOnce = false;
});

describe("DEFAULT_PAID_PLANS (o padrão fixo do sistema)", () => {
  it("tem exatamente os 3 planos definidos pelo Gabriel, com os valores exatos", () => {
    expect(DEFAULT_PAID_PLANS).toEqual([
      {
        name: "Help-Me! 🥹",
        durationMinutes: 30,
        amountCents: 400,
        downloadKbps: 10000,
        uploadKbps: 5000,
      },
      {
        name: "Xii Vai Demorar. 😌",
        durationMinutes: 60,
        amountCents: 600,
        downloadKbps: 20000,
        uploadKbps: 10000,
      },
      {
        name: "É Rapidinho. 😅",
        durationMinutes: 120,
        amountCents: 1000,
        downloadKbps: 35000,
        uploadKbps: 20000,
      },
    ]);
  });
});

describe("seedDefaultPaidPlans", () => {
  it("cria os 3 planos quando a filial não tem nenhum", async () => {
    const created = await seedDefaultPaidPlans(fakeAdmin, SCOPE);

    expect(created).toBe(3);
    expect(db.wifi_paid_plans).toHaveLength(3);
    expect(
      db.wifi_paid_plans.map((row) => ({
        name: row["name"],
        duration_minutes: row["duration_minutes"],
        amount_cents: row["amount_cents"],
        download_kbps: row["download_kbps"],
        upload_kbps: row["upload_kbps"],
        is_active: row["is_active"],
        company_id: row["company_id"],
        branch_id: row["branch_id"],
      })),
    ).toEqual([
      {
        name: "Help-Me! 🥹",
        duration_minutes: 30,
        amount_cents: 400,
        download_kbps: 10000,
        upload_kbps: 5000,
        is_active: true,
        company_id: COMPANY_ID,
        branch_id: BRANCH_ID,
      },
      {
        name: "Xii Vai Demorar. 😌",
        duration_minutes: 60,
        amount_cents: 600,
        download_kbps: 20000,
        upload_kbps: 10000,
        is_active: true,
        company_id: COMPANY_ID,
        branch_id: BRANCH_ID,
      },
      {
        name: "É Rapidinho. 😅",
        duration_minutes: 120,
        amount_cents: 1000,
        download_kbps: 35000,
        upload_kbps: 20000,
        is_active: true,
        company_id: COMPANY_ID,
        branch_id: BRANCH_ID,
      },
    ]);
  });

  it("não cria nada quando a filial já tem um plano personalizado", async () => {
    db.wifi_paid_plans.push({
      id: "fake-custom",
      company_id: COMPANY_ID,
      branch_id: BRANCH_ID,
      name: "Plano da casa",
      duration_minutes: 45,
      amount_cents: 700,
      download_kbps: null,
      upload_kbps: null,
      is_active: true,
    });

    const created = await seedDefaultPaidPlans(fakeAdmin, SCOPE);

    expect(created).toBe(0);
    expect(db.wifi_paid_plans).toHaveLength(1);
    expect(db.wifi_paid_plans[0]!["name"]).toBe("Plano da casa");
  });

  it("não cria nada quando a filial só tem plano inativo (contagem é de todos)", async () => {
    db.wifi_paid_plans.push({
      id: "fake-inactive",
      company_id: COMPANY_ID,
      branch_id: BRANCH_ID,
      name: "Plano antigo",
      duration_minutes: 60,
      amount_cents: 500,
      download_kbps: null,
      upload_kbps: null,
      is_active: false,
    });

    const created = await seedDefaultPaidPlans(fakeAdmin, SCOPE);

    expect(created).toBe(0);
    expect(db.wifi_paid_plans).toHaveLength(1);
  });

  it("rodar 2x não duplica (2ª vez vê os planos e não cria nada)", async () => {
    expect(await seedDefaultPaidPlans(fakeAdmin, SCOPE)).toBe(3);
    expect(await seedDefaultPaidPlans(fakeAdmin, SCOPE)).toBe(0);
    expect(db.wifi_paid_plans).toHaveLength(3);
  });

  it("semeadura concorrente (violação de unicidade num plano) não derruba o resto", async () => {
    race.failUniqueOnce = true;

    const created = await seedDefaultPaidPlans(fakeAdmin, SCOPE);

    expect(created).toBe(2);
    expect(db.wifi_paid_plans).toHaveLength(2);
    expect(db.wifi_paid_plans.map((row) => row["name"])).toEqual([
      "Xii Vai Demorar. 😌",
      "É Rapidinho. 😅",
    ]);
  });

  it("sem filial no escopo não cria nada", async () => {
    const created = await seedDefaultPaidPlans(fakeAdmin, {
      companyId: COMPANY_ID,
      branchId: null,
      role: "matriz",
      billingUnit: null,
    });

    expect(created).toBe(0);
    expect(db.wifi_paid_plans).toHaveLength(0);
  });
});
