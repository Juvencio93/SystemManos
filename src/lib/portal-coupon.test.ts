import { describe, expect, it } from "vitest";

import { normalizePortalCoupon } from "@/lib/portal-coupon";

describe("normalizePortalCoupon", () => {
  it("devolve null sem código — a tela de sucesso fica como hoje", () => {
    expect(normalizePortalCoupon(null, null)).toBeNull();
    expect(normalizePortalCoupon("", "Válido até dezembro")).toBeNull();
    expect(normalizePortalCoupon("   ", "Válido até dezembro")).toBeNull();
    expect(normalizePortalCoupon(undefined, undefined)).toBeNull();
  });

  it("mantém o código como digitado e a regra em texto simples", () => {
    expect(normalizePortalCoupon("VOLTE10", "Válido até 31/12/2026, uma vez por cliente.")).toEqual({
      code: "VOLTE10",
      terms: "Válido até 31/12/2026, uma vez por cliente.",
    });
  });

  it("remove espaços nas bordas e trata regra vazia como ausente", () => {
    expect(normalizePortalCoupon("  VOLTE10  ", "   ")).toEqual({ code: "VOLTE10", terms: null });
  });

  it("corta código e regra nos limites", () => {
    const coupon = normalizePortalCoupon("A".repeat(50), "B".repeat(250));
    expect(coupon?.code).toHaveLength(40);
    expect(coupon?.terms).toHaveLength(200);
  });
});
