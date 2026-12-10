/**
 * Caixa Extra v1 — testes dos helpers do portal pago (PR 3).
 */

import { describe, expect, it } from "vitest";

import {
  buildRouterLoginUrl,
  buildRouterLogoutUrl,
  formatPaidPlanDuration,
  formatPaidPlanPrice,
  formatPaidPlanSpeed,
  formatRescueCode,
  formatSecondsLeft,
  normalizeRescueCode,
  PAID_PORTAL_POLL_INTERVAL_MS,
  PAID_PORTAL_RELEASE_DELAY_MS,
  shouldAutoConnectPaid,
  shouldSkipSuccessChain,
} from "./pix-portal";

describe("formatPaidPlanDuration", () => {
  it("minutos e horas", () => {
    expect(formatPaidPlanDuration(5)).toBe("5 minutos");
    expect(formatPaidPlanDuration(30)).toBe("30 minutos");
    expect(formatPaidPlanDuration(60)).toBe("1 hora");
    expect(formatPaidPlanDuration(180)).toBe("3 horas");
    expect(formatPaidPlanDuration(1440)).toBe("24 horas");
    expect(formatPaidPlanDuration(90)).toBe("1h30");
  });
});

describe("formatPaidPlanPrice", () => {
  it("centavos → R$", () => {
    expect(formatPaidPlanPrice(500)).toBe("R$ 5,00");
    expect(formatPaidPlanPrice(1050)).toBe("R$ 10,50");
    expect(formatPaidPlanPrice(100)).toBe("R$ 1,00");
  });
});

describe("formatPaidPlanSpeed", () => {
  it("plano com banda e plano herdado", () => {
    expect(formatPaidPlanSpeed(20_000, 10_000)).toBe("20M down / 10M up");
    expect(formatPaidPlanSpeed(null, null)).toBe("velocidade da unidade");
    expect(formatPaidPlanSpeed(50_000, null)).toBe("50M down");
  });
});

describe("formatSecondsLeft", () => {
  it("segundos, minutos e horas", () => {
    expect(formatSecondsLeft(45)).toBe("45s");
    expect(formatSecondsLeft(300)).toBe("5min");
    expect(formatSecondsLeft(3661)).toBe("1h01min");
    expect(formatSecondsLeft(7200)).toBe("2h");
    expect(formatSecondsLeft(0)).toBe("0s");
  });
});

describe("buildRouterLoginUrl / buildRouterLogoutUrl (trava 1)", () => {
  const LOGIN_ONLY = "http://192.168.88.1/login";

  it("login com credenciais no hash, igual ao fluxo gratuito", () => {
    expect(
      buildRouterLoginUrl(LOGIN_ONLY, { username: "mt_abc", password: "segredo" }),
    ).toBe("http://192.168.88.1/login#u=mt_abc&p=segredo");
    expect(
      buildRouterLoginUrl(LOGIN_ONLY, {
        username: "mt_abc",
        password: "segredo",
        destination: "https://exemplo.com/",
      }),
    ).toBe("http://192.168.88.1/login#u=mt_abc&p=segredo&dst=https%3A%2F%2Fexemplo.com%2F");
  });

  it("logout deriva do link-login-only no gateway do kit atual", () => {
    expect(buildRouterLogoutUrl(LOGIN_ONLY)).toBe("http://192.168.88.1/logout");
    expect(buildRouterLogoutUrl("http://192.168.88.1/login?dst=http://x/")).toBe(
      "http://192.168.88.1/logout",
    );
  });

  it("rejeita URL que não é o login da RB", () => {
    expect(buildRouterLoginUrl("http://192.168.88.1/status", { username: "u", password: "p" })).toBeNull();
    expect(buildRouterLogoutUrl("http://192.168.88.1/status")).toBeNull();
    expect(buildRouterLogoutUrl("nota-url")).toBeNull();
    expect(buildRouterLogoutUrl("https://manostech-system.com.br/login")).toBeNull();
  });

  it("nunca usa o 10.5.50.1 de exemplo", () => {
    expect(buildRouterLogoutUrl("http://10.5.50.1/login")).toBe("http://10.5.50.1/logout");
  });
});

describe("normalizeRescueCode / formatRescueCode (trava 3)", () => {
  it("aceita com traço, minúsculas e espaços", () => {
    expect(normalizeRescueCode("K7M9-P2X4")).toBe("K7M9P2X4");
    expect(normalizeRescueCode("k7m9p2x4")).toBe("K7M9P2X4");
    expect(normalizeRescueCode(" K7M9 P2X4 ")).toBe("K7M9P2X4");
  });

  it("rejeita ambíguos, curtos e longos", () => {
    expect(normalizeRescueCode("K7M9-P2X0")).toBeNull();
    expect(normalizeRescueCode("K7M9-P2XO")).toBeNull();
    expect(normalizeRescueCode("K7M9-P2X1")).toBeNull();
    expect(normalizeRescueCode("K7M9-P2XI")).toBeNull();
    expect(normalizeRescueCode("K7M9")).toBeNull();
    expect(normalizeRescueCode("K7M9-P2X4-Z")).toBeNull();
    expect(normalizeRescueCode("")).toBeNull();
    expect(normalizeRescueCode(null)).toBeNull();
  });

  it("formata para exibição com traço no meio", () => {
    expect(formatRescueCode("K7M9P2X4")).toBe("K7M9-P2X4");
    expect(formatRescueCode(null)).toBe("");
  });
});

describe("shouldAutoConnectPaid (PR 1 — auto-handoff ao reabrir com passe pago)", () => {
  const loginOnly = "http://192.168.88.1/login";

  it("tenta o login sozinho quando há passe ativo e link-login-only", () => {
    expect(shouldAutoConnectPaid(true, loginOnly)).toBe(true);
  });

  it("não tenta sem passe ativo, mesmo com link-login-only", () => {
    expect(shouldAutoConnectPaid(false, loginOnly)).toBe(false);
  });

  it("não tenta sem link-login-only: não há para onde navegar", () => {
    expect(shouldAutoConnectPaid(true, null)).toBe(false);
    expect(shouldAutoConnectPaid(true, "")).toBe(false);
  });
});

describe("shouldSkipSuccessChain (volta do app do banco já pago)", () => {
  it("pula a contagem quando a cortesia já expirou (nada para trocar)", () => {
    expect(shouldSkipSuccessChain(false)).toBe(true);
  });

  it("mantém a contagem com a cortesia ativa (o cliente vê o resgate antes)", () => {
    expect(shouldSkipSuccessChain(true)).toBe(false);
  });
});

describe("constantes de tempo do portal pago (PR 1)", () => {
  it("polling leve de 3–5 s para detectar o pago enquanto aberto", () => {
    expect(PAID_PORTAL_POLL_INTERVAL_MS).toBeGreaterThanOrEqual(3000);
    expect(PAID_PORTAL_POLL_INTERVAL_MS).toBeLessThanOrEqual(5000);
    expect(PAID_PORTAL_POLL_INTERVAL_MS).toBe(4000);
  });

  it("tela 'liberando' visível o bastante para ler, sem enrolar", () => {
    expect(PAID_PORTAL_RELEASE_DELAY_MS).toBeGreaterThanOrEqual(500);
    expect(PAID_PORTAL_RELEASE_DELAY_MS).toBeLessThanOrEqual(1500);
    expect(PAID_PORTAL_RELEASE_DELAY_MS).toBe(800);
  });
});
