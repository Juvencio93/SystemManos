/**
 * Caixa Extra v1 — fluxo prático (ordem dele, 06/12).
 *
 * Cobre as decisões puras dos 6 ajustes (em `pix-portal.ts`, sem DOM —
 * o repo não tem infra de teste de componente):
 * 1. QR some no retorno da cortesia → `restoreSavedQr` (null = rebusca
 *    no servidor via showQrAgain);
 * 2. copiar o código de resgate reinicia a contagem → a contagem é
 *    `SUCCESS_CHAIN_COUNTDOWN_SECONDS` (o handler do botão usa a
 *    constante; o valor é testado aqui);
 * 3. contagem de 8 s → 3 s → `SUCCESS_CHAIN_COUNTDOWN_SECONDS`;
 * 4. idle-timeout da cortesia 60 s → 180 s → testado em
 *    `pix-radius.server.test.ts` (caso 2) e `caixa-extra-fase2.test.ts`
 *    (A9) — a constante é a mesma;
 * 5. volta do app do banco já pago pula a contagem quando a cortesia
 *    expirou → `shouldSkipSuccessChain`;
 * 6. já-pago sem retorno cativo tenta o login com link-login-only →
 *    `shouldAutoConnectPaid` (a falha vira erro inline na tela, sem
 *    toast genérico — comportamento do componente).
 */

import { describe, expect, it } from "vitest";

import {
  restoreSavedQr,
  shouldAutoConnectPaid,
  shouldSkipSuccessChain,
  SUCCESS_CHAIN_COUNTDOWN_SECONDS,
} from "./pix-portal";

const TXID = "MTF5AA7E28550CCAEC687AA418";

function savedQr(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    txid: TXID,
    pixPayload: "00020126580014br.gov.bcb.pix0136abc",
    pixQrImage: "iVBORw0KGgo=",
    qrExpiresAt: "2026-12-06T17:58:15.000Z",
    planName: "Xii Vai Demorar.",
    amountCents: 600,
    ...overrides,
  });
}

describe("fluxo prático (1) — restoreSavedQr", () => {
  it("QR salvo válido volta com todos os campos", () => {
    expect(restoreSavedQr(savedQr(), TXID)).toEqual({
      txid: TXID,
      pixPayload: "00020126580014br.gov.bcb.pix0136abc",
      pixQrImage: "iVBORw0KGgo=",
      qrExpiresAt: "2026-12-06T17:58:15.000Z",
      planName: "Xii Vai Demorar.",
      amountCents: 600,
    });
  });

  it("sem nada salvo (iOS perde o storage) → null, o portal rebusca no servidor", () => {
    expect(restoreSavedQr(null, TXID)).toBeNull();
    expect(restoreSavedQr("", TXID)).toBeNull();
  });

  it("JSON corrompido → null, sem quebrar a tela", () => {
    expect(restoreSavedQr("{txid:", TXID)).toBeNull();
    expect(restoreSavedQr("123", TXID)).toBeNull();
  });

  it("txid diferente → null (nunca restaura o QR de outra compra)", () => {
    expect(restoreSavedQr(savedQr(), "MTFOUTROTXID000000000000")).toBeNull();
  });

  it("campos do QR incompletos → null", () => {
    expect(restoreSavedQr(savedQr({ pixPayload: "" }), TXID)).toBeNull();
    expect(restoreSavedQr(savedQr({ pixPayload: undefined }), TXID)).toBeNull();
    expect(restoreSavedQr(savedQr({ amountCents: "600" }), TXID)).toBeNull();
    expect(restoreSavedQr(savedQr({ qrExpiresAt: undefined }), TXID)).toBeNull();
  });

  it("sem imagem do QR → pixQrImage null (o payload basta para copiar)", () => {
    expect(restoreSavedQr(savedQr({ pixQrImage: null }), TXID)?.pixQrImage).toBeNull();
  });
});

describe("fluxo prático (2+3) — contagem da troca automática", () => {
  it("3 s: o código de resgate já é exibido depois, na tela de já-pago", () => {
    expect(SUCCESS_CHAIN_COUNTDOWN_SECONDS).toBe(3);
  });
});

describe("fluxo prático (5) — shouldSkipSuccessChain", () => {
  it("volta do banco já pago + cortesia expirada → troca direta, sem contagem", () => {
    expect(shouldSkipSuccessChain(false)).toBe(true);
  });

  it("cortesia ainda ativa → contagem normal (o cliente vê o código antes da troca)", () => {
    expect(shouldSkipSuccessChain(true)).toBe(false);
  });
});

describe("fluxo prático (6) — shouldAutoConnectPaid", () => {
  it("passe ativo + link-login-only (handoff ou URL) → tenta o login sozinho", () => {
    expect(shouldAutoConnectPaid(true, "http://192.168.88.1/login")).toBe(true);
  });

  it("sem passe ativo → não tenta", () => {
    expect(shouldAutoConnectPaid(false, "http://192.168.88.1/login")).toBe(false);
  });

  it("sem link-login-only → não tenta (não há para onde navegar)", () => {
    expect(shouldAutoConnectPaid(true, null)).toBe(false);
    expect(shouldAutoConnectPaid(true, "")).toBe(false);
  });
});
