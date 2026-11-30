import { describe, expect, it } from "vitest";

import {
  isCompanyPortalActive,
  isParentCompanyPortalActive,
  type PortalCompanyFlags,
} from "./portals.functions";

// Empresa suspensa por falta de pagamento (Bloco 2) tem os check-ins
// bloqueados no portal, mas continuava aparecendo como ATIVA na lista
// de portais. A lista tem que refletir a realidade: suspenso = inativo.
// Só 'suspended' bloqueia — 'past_due' (carência) continua com Wi-Fi
// funcionando, então não muda o active.

function company(overrides: Partial<PortalCompanyFlags> = {}): PortalCompanyFlags {
  return {
    blocked: false,
    billing_blocked: false,
    status: "ativa",
    portal_active: true,
    billing_status: "active",
    ...overrides,
  };
}

describe("isCompanyPortalActive (lista de portais, Bloco 2)", () => {
  it("empresa suspensa aparece como inativa", () => {
    expect(isCompanyPortalActive(company({ billing_status: "suspended" }))).toBe(false);
  });

  it("empresa em carência (past_due) continua ativa", () => {
    expect(isCompanyPortalActive(company({ billing_status: "past_due" }))).toBe(true);
  });

  it("empresa em dia continua ativa", () => {
    expect(isCompanyPortalActive(company({ billing_status: "active" }))).toBe(true);
  });

  it("sem billing_status (pré-migration) continua ativa — nada suspenso", () => {
    expect(isCompanyPortalActive(company({ billing_status: null }))).toBe(true);
    const { billing_status: _ignored, ...withoutField } = company();
    expect(isCompanyPortalActive(withoutField)).toBe(true);
  });

  it("os outros bloqueios não mudam: blocked, billing_blocked, status e portal_active", () => {
    expect(isCompanyPortalActive(company({ blocked: true }))).toBe(false);
    expect(isCompanyPortalActive(company({ billing_blocked: true }))).toBe(false);
    expect(isCompanyPortalActive(company({ status: "inativa" }))).toBe(false);
    expect(isCompanyPortalActive(company({ portal_active: false }))).toBe(false);
    // Suspensa continua inativa mesmo com todo o resto ok — e os outros
    // bloqueios continuam valendo mesmo sem suspensão.
    expect(
      isCompanyPortalActive(company({ billing_status: "suspended", portal_active: true })),
    ).toBe(false);
    expect(isCompanyPortalActive(company({ billing_status: "past_due", blocked: true }))).toBe(
      false,
    );
  });
});

describe("isParentCompanyPortalActive (filiais e eventos derivados)", () => {
  it("filial/evento de empresa suspensa aparece como inativo", () => {
    expect(
      isParentCompanyPortalActive(company({ billing_status: "suspended" })),
    ).toBe(false);
  });

  it("filial/evento de empresa em carência (past_due) continua ativo", () => {
    expect(isParentCompanyPortalActive(company({ billing_status: "past_due" }))).toBe(true);
  });

  it("filial/evento de empresa em dia continua ativo", () => {
    expect(isParentCompanyPortalActive(company({ billing_status: "active" }))).toBe(true);
  });

  it("sem empresa-mãe, inativo; demais bloqueios da mãe continuam valendo", () => {
    expect(isParentCompanyPortalActive(null)).toBe(false);
    expect(isParentCompanyPortalActive(undefined)).toBe(false);
    expect(isParentCompanyPortalActive(company({ blocked: true }))).toBe(false);
    expect(isParentCompanyPortalActive(company({ billing_blocked: true }))).toBe(false);
    expect(isParentCompanyPortalActive(company({ status: "inativa" }))).toBe(false);
  });
});
