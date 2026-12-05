import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { summarizeCaixaExtraOverview, type CaixaExtraOverviewInput } from "./caixa-extra-overview";

// 2026-12-07 é uma segunda-feira. Dezembro no Brasil é UTC-3 (sem DST):
// 15:00Z = 12:00 em America/Sao_Paulo; a meia-noite de hoje em SP é 03:00Z.
const NOW = new Date("2026-12-07T15:00:00Z");
const TODAY_START_SP = "2026-12-07T03:00:00Z";
const JUST_BEFORE_TODAY_SP = "2026-12-07T02:59:59Z";
const SEVEN_DAYS_AGO = "2026-11-30T15:00:00Z";
const JUST_BEFORE_7D = "2026-11-30T14:59:59Z";
const THIRTY_DAYS_AGO = "2026-11-07T15:00:00Z";
const JUST_BEFORE_30D = "2026-11-07T14:59:59Z";

const UNIT_A = {
  branchId: "branch-a",
  companyId: "company-a",
  companyName: "Empresa A",
  branchName: "Filial Centro",
  isHeadquarters: false,
};

const UNIT_B = {
  branchId: "branch-b",
  companyId: "company-b",
  companyName: "Empresa B",
  branchName: "Filial Norte",
  isHeadquarters: false,
};

// Sede: empresa de uma só unidade opera o hotspot na sede e configura o
// Caixa Extra nela — a sede entra na visão geral como unidade normal.
const UNIT_HQ = {
  branchId: "branch-hq",
  companyId: "company-hq",
  companyName: "Empresa HQ",
  branchName: "Matriz",
  isHeadquarters: true,
};

function baseInput(overrides: Partial<CaixaExtraOverviewInput> = {}): CaixaExtraOverviewInput {
  return {
    units: [UNIT_A, UNIT_B],
    configs: [],
    plans: [],
    paidPasses: [],
    charges: [],
    now: NOW,
    ...overrides,
  };
}

describe("summarizeCaixaExtraOverview", () => {
  it("filial sem config, sem planos e sem passes sai zerada com PSP não configurado", () => {
    const { rows, totals } = summarizeCaixaExtraOverview(baseInput());
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.pspProvider).toBeNull();
      expect(row.pspStatus).toBeNull();
      expect(row.activePlans).toBe(0);
      expect(row.paidPasses).toBe(0);
      expect(row.revenueTodayCents).toBe(0);
      expect(row.revenue7dCents).toBe(0);
      expect(row.revenue30dCents).toBe(0);
    }
    expect(totals).toEqual({
      activePlans: 0,
      paidPasses: 0,
      revenueTodayCents: 0,
      revenue7dCents: 0,
      revenue30dCents: 0,
    });
  });

  it("sede entra na visão geral como unidade normal (isHeadquarters: true)", () => {
    const { rows } = summarizeCaixaExtraOverview(
      baseInput({
        units: [UNIT_HQ, UNIT_A],
        configs: [{ branchId: "branch-hq", pspProvider: "asaas", status: "active" }],
        plans: [{ branchId: "branch-hq", isActive: true }],
      }),
    );
    expect(rows).toHaveLength(2);
    const hq = rows.find((row) => row.branchId === "branch-hq")!;
    expect(hq.isHeadquarters).toBe(true);
    expect(hq.pspProvider).toBe("asaas");
    expect(hq.activePlans).toBe(1);
  });

  it("conta só planos ativos e mostra PSP e status da config", () => {
    const { rows } = summarizeCaixaExtraOverview(
      baseInput({
        configs: [{ branchId: "branch-a", pspProvider: "asaas", status: "active" }],
        plans: [
          { branchId: "branch-a", isActive: true },
          { branchId: "branch-a", isActive: true },
          { branchId: "branch-a", isActive: false },
          { branchId: "branch-b", isActive: true },
        ],
      }),
    );
    const rowA = rows.find((row) => row.branchId === "branch-a")!;
    expect(rowA.pspProvider).toBe("asaas");
    expect(rowA.pspStatus).toBe("active");
    expect(rowA.activePlans).toBe(2);
    const rowB = rows.find((row) => row.branchId === "branch-b")!;
    expect(rowB.pspProvider).toBeNull();
    expect(rowB.activePlans).toBe(1);
  });

  it("soma a receita em hoje/7d/30d com base no paid_at (fuso America/Sao_Paulo)", () => {
    const { rows } = summarizeCaixaExtraOverview(
      baseInput({
        paidPasses: [
          { id: "pass-today", branchId: "branch-a", paidAt: TODAY_START_SP },
          { id: "pass-yesterday", branchId: "branch-a", paidAt: JUST_BEFORE_TODAY_SP },
          { id: "pass-7d", branchId: "branch-a", paidAt: SEVEN_DAYS_AGO },
          { id: "pass-before-7d", branchId: "branch-a", paidAt: JUST_BEFORE_7D },
          { id: "pass-30d", branchId: "branch-a", paidAt: THIRTY_DAYS_AGO },
          { id: "pass-before-30d", branchId: "branch-a", paidAt: JUST_BEFORE_30D },
          { id: "pass-b", branchId: "branch-b", paidAt: TODAY_START_SP },
        ],
        charges: [
          { passId: "pass-today", amountCents: 500, paidAt: TODAY_START_SP },
          { passId: "pass-yesterday", amountCents: 1000, paidAt: JUST_BEFORE_TODAY_SP },
          { passId: "pass-7d", amountCents: 2000, paidAt: SEVEN_DAYS_AGO },
          { passId: "pass-before-7d", amountCents: 4000, paidAt: JUST_BEFORE_7D },
          { passId: "pass-30d", amountCents: 8000, paidAt: THIRTY_DAYS_AGO },
          { passId: "pass-before-30d", amountCents: 16000, paidAt: JUST_BEFORE_30D },
          { passId: "pass-b", amountCents: 700, paidAt: TODAY_START_SP },
        ],
      }),
    );
    const rowA = rows.find((row) => row.branchId === "branch-a")!;
    expect(rowA.paidPasses).toBe(6);
    // Hoje (a partir da meia-noite em SP): só o passe de hoje.
    expect(rowA.revenueTodayCents).toBe(500);
    // 7 dias: hoje + ontem + exatamente 7 dias atrás.
    expect(rowA.revenue7dCents).toBe(500 + 1000 + 2000);
    // 30 dias: tudo acima + o de 8 e o de 30 dias atrás.
    expect(rowA.revenue30dCents).toBe(500 + 1000 + 2000 + 4000 + 8000);
    const rowB = rows.find((row) => row.branchId === "branch-b")!;
    expect(rowB.paidPasses).toBe(1);
    expect(rowB.revenueTodayCents).toBe(700);
    expect(rowB.revenue7dCents).toBe(700);
    expect(rowB.revenue30dCents).toBe(700);
  });

  it("totais somam todas as filiais", () => {
    const { totals } = summarizeCaixaExtraOverview(
      baseInput({
        paidPasses: [
          { id: "pass-a", branchId: "branch-a", paidAt: TODAY_START_SP },
          { id: "pass-b", branchId: "branch-b", paidAt: TODAY_START_SP },
        ],
        charges: [
          { passId: "pass-a", amountCents: 500, paidAt: TODAY_START_SP },
          { passId: "pass-b", amountCents: 700, paidAt: TODAY_START_SP },
        ],
      }),
    );
    expect(totals.paidPasses).toBe(2);
    expect(totals.revenueTodayCents).toBe(1200);
    expect(totals.revenue7dCents).toBe(1200);
    expect(totals.revenue30dCents).toBe(1200);
  });

  it("ignora cobrança de passe não pago, cobrança futura e cobrança sem data", () => {
    const { rows } = summarizeCaixaExtraOverview(
      baseInput({
        paidPasses: [
          { id: "pass-ok", branchId: "branch-a", paidAt: TODAY_START_SP },
          { id: "pass-no-date", branchId: "branch-a", paidAt: null },
        ],
        charges: [
          { passId: "pass-ok", amountCents: 500, paidAt: TODAY_START_SP },
          // Passe que não está na lista de pagos (ex.: pendente/expirado).
          { passId: "pass-pending", amountCents: 9999, paidAt: TODAY_START_SP },
          // Cobrança com data no futuro não entra em nenhuma janela.
          { passId: "pass-ok", amountCents: 9999, paidAt: "2026-12-08T15:00:00Z" },
          // Sem paid_at na cobrança e sem paid_at no passe: sem janela.
          { passId: "pass-no-date", amountCents: 9999, paidAt: null },
        ],
      }),
    );
    const rowA = rows.find((row) => row.branchId === "branch-a")!;
    expect(rowA.paidPasses).toBe(2);
    expect(rowA.revenueTodayCents).toBe(500);
    expect(rowA.revenue7dCents).toBe(500);
    expect(rowA.revenue30dCents).toBe(500);
  });

  it("usa o paid_at do passe quando a cobrança não tem paid_at", () => {
    const { rows } = summarizeCaixaExtraOverview(
      baseInput({
        paidPasses: [{ id: "pass-ok", branchId: "branch-a", paidAt: TODAY_START_SP }],
        charges: [{ passId: "pass-ok", amountCents: 500, paidAt: null }],
      }),
    );
    const rowA = rows.find((row) => row.branchId === "branch-a")!;
    expect(rowA.revenueTodayCents).toBe(500);
    expect(rowA.revenue30dCents).toBe(500);
  });

  it("ordena as linhas por empresa e depois por filial", () => {
    const { rows } = summarizeCaixaExtraOverview(
      baseInput({
        units: [
          { branchId: "b2", companyId: "c2", companyName: "Zebra", branchName: "Filial B", isHeadquarters: false },
          { branchId: "b1", companyId: "c1", companyName: "Abacaxi", branchName: "Filial A", isHeadquarters: false },
          { branchId: "b3", companyId: "c1", companyName: "Abacaxi", branchName: "Filial C", isHeadquarters: false },
        ],
      }),
    );
    expect(rows.map((row) => row.branchId)).toEqual(["b1", "b3", "b2"]);
  });
});

describe("hotspot.tsx sem Caixa Extra", () => {
  it("não importa nem usa CaixaExtraConfig (a seção vive na rota /caixa-extra)", () => {
    const hotspotPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "routes",
      "_authenticated",
      "hotspot.tsx",
    );
    const source = readFileSync(hotspotPath, "utf8");
    expect(source).not.toContain("CaixaExtraConfig");
    expect(source).not.toContain("caixa-extra-config");
  });
});
