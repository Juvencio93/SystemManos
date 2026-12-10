/**
 * Caixa Extra — P1 (PR 0): testes da unidade de cobrança única.
 *
 * Cobre `resolveBillingUnit` (filial válida, filial de outra empresa,
 * empresa → sede, empresa sem sede, fail-open), os dois filtros
 * canônicos e `requireBillingUnit`. O `admin` é falso (em memória) com
 * o encadeamento do Supabase registrado — nenhum teste toca na rede
 * nem no banco real.
 */

import { describe, expect, it } from "vitest";

import {
  applyBillingUnitFilter,
  applyHotspotUnitFilter,
  requireBillingUnit,
  resolveBillingUnit,
  type BillingUnit,
} from "./billing-unit";

const COMPANY_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_COMPANY_ID = "00000000-0000-4000-8000-000000000009";
const HQ_BRANCH_ID = "00000000-0000-4000-8000-000000000002";
const BRANCH_ID = "00000000-0000-4000-8000-000000000003";
const OTHER_BRANCH_ID = "00000000-0000-4000-8000-000000000004";

type Row = Record<string, unknown>;
type FilterCall = { op: string; column: string; value: unknown };

/** Fake do Supabase que avalia os filtros num store em memória e registra o encadeamento. */
class FakeQuery {
  private filters: FilterCall[] = [];

  constructor(
    private readonly table: string,
    private readonly store: Record<string, Row[]>,
    private readonly log: Array<{ table: string; filters: FilterCall[] }>,
  ) {
    this.log.push({ table, filters: this.filters });
  }

  select(_cols: string): this {
    return this;
  }

  eq(col: string, value: unknown): this {
    this.filters.push({ op: "eq", column: col, value });
    return this;
  }

  is(col: string, value: unknown): this {
    this.filters.push({ op: "is", column: col, value });
    return this;
  }

  order(_col: string, _options?: { ascending?: boolean }): this {
    return this;
  }

  limit(_n: number): this {
    return this;
  }

  async maybeSingle() {
    const rows = (this.store[this.table] ?? []).filter((row) =>
      this.filters.every((filter) =>
        filter.op === "eq"
          ? row[filter.column] === filter.value
          : filter.value === null
            ? row[filter.column] == null
            : row[filter.column] === filter.value,
      ),
    );
    return { data: rows[0] ?? null, error: null };
  }
}

function makeFakeAdmin(overrides: { branches?: Row[]; throwOn?: string } = {}) {
  const log: Array<{ table: string; filters: FilterCall[] }> = [];
  const store: Record<string, Row[]> = {
    branches: overrides.branches ?? [
      {
        id: HQ_BRANCH_ID,
        company_id: COMPANY_ID,
        is_headquarters: true,
        created_at: "2026-01-01T00:00:00.000Z",
      },
      {
        id: BRANCH_ID,
        company_id: COMPANY_ID,
        is_headquarters: false,
        created_at: "2026-01-02T00:00:00.000Z",
      },
      {
        id: OTHER_BRANCH_ID,
        company_id: OTHER_COMPANY_ID,
        is_headquarters: true,
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
  const admin = {
    from(table: string) {
      if (overrides.throwOn === table) throw new Error("banco fora do ar");
      return new FakeQuery(table, store, log);
    },
  };
  return { admin: admin as any, log };
}

const HQ_UNIT: BillingUnit = {
  companyId: COMPANY_ID,
  branchId: HQ_BRANCH_ID,
  isHeadquarters: true,
};

describe("resolveBillingUnit", () => {
  it("filial da própria empresa resolve com isHeadquarters=false", async () => {
    const { admin } = makeFakeAdmin();
    const unit = await resolveBillingUnit(admin, {
      companyId: COMPANY_ID,
      branchId: BRANCH_ID,
    });
    expect(unit).toEqual({
      companyId: COMPANY_ID,
      branchId: BRANCH_ID,
      isHeadquarters: false,
    });
  });

  it("filial sede resolve com isHeadquarters=true", async () => {
    const { admin } = makeFakeAdmin();
    const unit = await resolveBillingUnit(admin, {
      companyId: COMPANY_ID,
      branchId: HQ_BRANCH_ID,
    });
    expect(unit).toEqual(HQ_UNIT);
  });

  it("filial de outra empresa → null (fail-closed)", async () => {
    const { admin } = makeFakeAdmin();
    const unit = await resolveBillingUnit(admin, {
      companyId: COMPANY_ID,
      branchId: OTHER_BRANCH_ID,
    });
    expect(unit).toBeNull();
  });

  it("filial inexistente → null", async () => {
    const { admin } = makeFakeAdmin();
    const unit = await resolveBillingUnit(admin, {
      companyId: COMPANY_ID,
      branchId: "00000000-0000-4000-8000-000000000099",
    });
    expect(unit).toBeNull();
  });

  it("sem filial, empresa com sede → a sede", async () => {
    const { admin } = makeFakeAdmin();
    const unit = await resolveBillingUnit(admin, { companyId: COMPANY_ID });
    expect(unit).toEqual(HQ_UNIT);
  });

  it("sem filial, empresa sem sede → null", async () => {
    const { admin } = makeFakeAdmin({ branches: [] });
    const unit = await resolveBillingUnit(admin, { companyId: COMPANY_ID });
    expect(unit).toBeNull();
  });

  it("empresa sem companyId → null", async () => {
    const { admin } = makeFakeAdmin();
    expect(await resolveBillingUnit(admin, { companyId: "" })).toBeNull();
  });

  it("erro de banco → null (fail-open)", async () => {
    const { admin } = makeFakeAdmin({ throwOn: "branches" });
    const unit = await resolveBillingUnit(admin, { companyId: COMPANY_ID });
    expect(unit).toBeNull();
  });
});

describe("applyBillingUnitFilter", () => {
  it("aplica company_id + branch_id real (nunca NULL)", async () => {
    const { admin, log } = makeFakeAdmin();
    const query = applyBillingUnitFilter(
      admin.from("branch_pix_configs").select("id"),
      HQ_UNIT,
    );
    await query.maybeSingle();
    expect(log).toHaveLength(1);
    expect(log[0]?.filters).toEqual([
      { op: "eq", column: "company_id", value: COMPANY_ID },
      { op: "eq", column: "branch_id", value: HQ_BRANCH_ID },
    ]);
  });
});

describe("applyHotspotUnitFilter", () => {
  it("com filial: eq company_id + eq branch_id", async () => {
    const { admin, log } = makeFakeAdmin();
    const query = applyHotspotUnitFilter(
      admin.from("hotspot_configs").select("id"),
      COMPANY_ID,
      BRANCH_ID,
    );
    await query.maybeSingle();
    expect(log[0]?.filters).toEqual([
      { op: "eq", column: "company_id", value: COMPANY_ID },
      { op: "eq", column: "branch_id", value: BRANCH_ID },
    ]);
  });

  it("sede: eq company_id + is branch_id null (convenção do hotspot)", async () => {
    const { admin, log } = makeFakeAdmin();
    const query = applyHotspotUnitFilter(
      admin.from("hotspot_configs").select("id"),
      COMPANY_ID,
      null,
    );
    await query.maybeSingle();
    expect(log[0]?.filters).toEqual([
      { op: "eq", column: "company_id", value: COMPANY_ID },
      { op: "is", column: "branch_id", value: null },
    ]);
  });
});

describe("requireBillingUnit", () => {
  it("devolve a unidade quando existe", () => {
    expect(requireBillingUnit({ billingUnit: HQ_UNIT })).toEqual(HQ_UNIT);
  });

  it("sem unidade, erro leigo pedindo a filial", () => {
    expect(() => requireBillingUnit({ billingUnit: null })).toThrow(
      "Escolha uma filial para configurar o Recebimento Pix.",
    );
  });
});
