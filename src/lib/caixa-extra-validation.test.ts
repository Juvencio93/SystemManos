import { describe, expect, it } from "vitest";

import {
  createPlanSchema,
  parseOrFriendlyError,
  savePixConfigSchema,
} from "./caixa-extra.functions";

// O erro de validação nunca pode vazar o JSON cru do Zod para o toast da
// tela (print do Gabriel, 05/12): a mensagem tem que ser só a frase leiga
// da primeira issue, sem `origin`/`code`/`path`/`minimum`.

const TARGET = {
  kind: "branch",
  targetId: "00000000-0000-4000-8000-000000000001",
} as const;

const VALID_PIX_CONFIG = {
  ...TARGET,
  provider: "asaas",
  pixKey: "chave-exemplo",
  pixKeyType: "random",
  manualOverride: false,
};

const VALID_PLAN = {
  ...TARGET,
  name: "1 hora",
  durationMinutes: 60,
  amountCents: 500,
};

function expectFriendlyMessage(fn: () => unknown, message: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    const text = (error as Error).message;
    expect(text).toBe(message);
    expect(text).not.toContain("origin");
    expect(text).not.toContain("too_small");
    expect(text).not.toContain("path");
    expect(text).not.toContain("minimum");
    expect(text).not.toContain("[{");
    return;
  }
  throw new Error("esperava erro de validação, mas não houve erro");
}

describe("parseOrFriendlyError (Caixa Extra)", () => {
  it("salvar sem chave Pix retorna só 'Informe a chave Pix.'", () => {
    expectFriendlyMessage(
      () => parseOrFriendlyError(savePixConfigSchema, { ...VALID_PIX_CONFIG, pixKey: "" }),
      "Informe a chave Pix.",
    );
  });

  it("chave Pix só com espaços também é campo vazio", () => {
    expectFriendlyMessage(
      () => parseOrFriendlyError(savePixConfigSchema, { ...VALID_PIX_CONFIG, pixKey: "   " }),
      "Informe a chave Pix.",
    );
  });

  it("plano sem nome retorna só 'Informe o nome do plano.'", () => {
    expectFriendlyMessage(
      () => parseOrFriendlyError(createPlanSchema, { ...VALID_PLAN, name: "" }),
      "Informe o nome do plano.",
    );
  });

  it("plano com valor zero retorna só a mensagem de valor", () => {
    expectFriendlyMessage(
      () => parseOrFriendlyError(createPlanSchema, { ...VALID_PLAN, amountCents: 0 }),
      "O valor precisa ser maior que zero.",
    );
  });

  it("payload válido passa e volta com a chave aparada", () => {
    const parsed = parseOrFriendlyError(savePixConfigSchema, {
      ...VALID_PIX_CONFIG,
      pixKey: "  chave-exemplo  ",
    });
    expect(parsed.pixKey).toBe("chave-exemplo");
  });
});
