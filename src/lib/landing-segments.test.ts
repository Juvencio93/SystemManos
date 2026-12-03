import { describe, expect, it } from "vitest";
import {
  LANDING_SEGMENTS,
  buildLandingPreSaleSummary,
  calculateLandingContacts,
  calculateLandingScenarios,
} from "./landing-segments";

describe("calculadora de contatos da landing", () => {
  it("usa 25% como cenário inicial conservador nos segmentos", () => {
    expect(
      calculateLandingContacts(
        LANDING_SEGMENTS.bar.calculator.movement,
        LANDING_SEGMENTS.bar.calculator.frequency,
        25,
      ),
    ).toBe(520);
    expect(
      calculateLandingContacts(
        LANDING_SEGMENTS.padaria.calculator.movement,
        LANDING_SEGMENTS.padaria.calculator.frequency,
        25,
      ),
    ).toBe(1050);
    expect(
      calculateLandingContacts(
        LANDING_SEGMENTS.loja.calculator.movement,
        LANDING_SEGMENTS.loja.calculator.frequency,
        25,
      ),
    ).toBe(390);
    expect(
      calculateLandingContacts(
        LANDING_SEGMENTS.eventos.calculator.movement,
        LANDING_SEGMENTS.eventos.calculator.frequency,
        25,
      ),
    ).toBe(300);
  });

  it("mostra cenários conservador, provável e forte", () => {
    expect(calculateLandingScenarios(80, 26).map((scenario) => scenario.contacts)).toEqual([
      312, 520, 832,
    ]);
  });

  it("limita valores inválidos sem gerar número negativo", () => {
    expect(calculateLandingContacts(-10, 26, 25)).toBe(0);
    expect(calculateLandingContacts(80, 26, 140)).toBe(2080);
  });

  it("leva segmento, números e estimativa para a pré-venda", () => {
    const summary = buildLandingPreSaleSummary(LANDING_SEGMENTS.padaria, {
      movement: 140,
      frequency: 30,
      adhesion: 25,
      estimatedContacts: 1050,
    });
    expect(summary).toContain("padaria e confeitaria");
    expect(summary).toContain("140 clientes/dia");
    expect(summary).toContain("1.050 contatos captados por mês");
  });
});
