import { describe, expect, it } from "vitest";

import {
  normalizePortalCoupon,
  PORTAL_SUCCESS_HOLD_SECONDS,
  shouldHoldPortalSuccess,
} from "@/lib/portal-coupon";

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

describe("shouldHoldPortalSuccess", () => {
  const base = {
    isDemo: false,
    checkinBlocked: false,
    hasBanner: false,
    hasRouterLogin: false,
    hasCoupon: false,
  };

  it("não segura sem cupom e sem banner — segue o redirecionamento de 700ms", () => {
    expect(shouldHoldPortalSuccess(base)).toBe(false);
    expect(shouldHoldPortalSuccess({ ...base, hasRouterLogin: true })).toBe(false);
  });

  it("segura quando há cupom, mesmo sem banner e sem login do roteador", () => {
    expect(shouldHoldPortalSuccess({ ...base, hasCoupon: true })).toBe(true);
  });

  it("mantém o hold de banner de antes (exige login do roteador)", () => {
    expect(shouldHoldPortalSuccess({ ...base, hasBanner: true, hasRouterLogin: true })).toBe(true);
    expect(shouldHoldPortalSuccess({ ...base, hasBanner: true })).toBe(false);
  });

  it("nunca segura na demonstração nem com o check-in bloqueado", () => {
    expect(shouldHoldPortalSuccess({ ...base, hasCoupon: true, isDemo: true })).toBe(false);
    expect(shouldHoldPortalSuccess({ ...base, hasCoupon: true, checkinBlocked: true })).toBe(false);
    expect(shouldHoldPortalSuccess({ ...base, hasBanner: true, hasRouterLogin: true, isDemo: true })).toBe(false);
  });

  it("o hold dura 10s, no padrão do hold de banner", () => {
    expect(PORTAL_SUCCESS_HOLD_SECONDS).toBe(10);
  });
});
