import { describe, expect, it } from "vitest";

import { assertLynxPixProductionMode } from "./caixa-extra.functions";
import { isReusablePendingPixPass } from "./pix-pass.server";

// Fase 0 da auditoria do Caixa Extra (06/12): C1 (chave de testes da
// LynxPix não vende) e C4 (QR pendente ainda vivo é reutilizado, não
// gera segunda cobrança).

describe("C1 — assertLynxPixProductionMode", () => {
  it("recusa chave de testes da LynxPix com mensagem leiga", () => {
    expect(() => assertLynxPixProductionMode("lynxpix", "test")).toThrow(
      /chave.*de testes/i,
    );
    expect(() => assertLynxPixProductionMode("lynxpix", "test")).toThrow(
      /produção/,
    );
  });

  it("aceita chave de produção da LynxPix", () => {
    expect(() => assertLynxPixProductionMode("lynxpix", "live")).not.toThrow();
  });

  it("aceita modo desconhecido da LynxPix (sem travar o salvamento)", () => {
    expect(() => assertLynxPixProductionMode("lynxpix", null)).not.toThrow();
  });

  it("não trava outros PSPs mesmo em modo de testes", () => {
    expect(() => assertLynxPixProductionMode("asaas", "test")).not.toThrow();
    expect(() => assertLynxPixProductionMode("mercadopago", "test")).not.toThrow();
    expect(() => assertLynxPixProductionMode("efi", "test")).not.toThrow();
  });
});

describe("C4 — isReusablePendingPixPass", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");

  it("reutiliza passe pending com QR ainda vivo", () => {
    expect(
      isReusablePendingPixPass(
        { status: "pending", qr_expires_at: "2026-12-06T12:09:00.000Z" },
        now,
      ),
    ).toBe(true);
  });

  it("não reutiliza passe pending com QR vencido", () => {
    expect(
      isReusablePendingPixPass(
        { status: "pending", qr_expires_at: "2026-12-06T11:59:59.000Z" },
        now,
      ),
    ).toBe(false);
  });

  it("não reutiliza passe pending sem expiração do QR", () => {
    expect(
      isReusablePendingPixPass({ status: "pending", qr_expires_at: null }, now),
    ).toBe(false);
  });

  it("não reutiliza passe já pago, mesmo com QR vivo", () => {
    expect(
      isReusablePendingPixPass(
        { status: "paid", qr_expires_at: "2026-12-06T12:09:00.000Z" },
        now,
      ),
    ).toBe(false);
  });

  it("não reutiliza passe expirado nem entrada vazia", () => {
    expect(
      isReusablePendingPixPass(
        { status: "expired", qr_expires_at: "2026-12-06T12:09:00.000Z" },
        now,
      ),
    ).toBe(false);
    expect(isReusablePendingPixPass(null, now)).toBe(false);
    expect(isReusablePendingPixPass(undefined, now)).toBe(false);
  });
});
