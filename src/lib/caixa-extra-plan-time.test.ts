import { describe, expect, it } from "vitest";

import { minutesToHoursLabel, parseHoursToMinutes } from "./caixa-extra-plan-time";

// Tempo do plano em HORAS (ordem do Gabriel, 05/12): o cliente digita em
// horas e o sistema converte para minutos. O banco continua em minutos.

describe("parseHoursToMinutes", () => {
  it("'1' -> 60 minutos", () => {
    expect(parseHoursToMinutes("1")).toBe(60);
  });

  it("'1,5' (vírgula) -> 90 minutos", () => {
    expect(parseHoursToMinutes("1,5")).toBe(90);
  });

  it("'1.5' (ponto) -> 90 minutos", () => {
    expect(parseHoursToMinutes("1.5")).toBe(90);
  });

  it("'0,75' -> 45 minutos", () => {
    expect(parseHoursToMinutes("0,75")).toBe(45);
  });

  it("'24' -> 1440 minutos (máximo)", () => {
    expect(parseHoursToMinutes("24")).toBe(1440);
  });

  it("'0,08' arredonda para 5 minutos (mínimo)", () => {
    expect(parseHoursToMinutes("0,08")).toBe(5);
  });

  it("vazio, zero, negativo e texto -> null", () => {
    expect(parseHoursToMinutes("")).toBeNull();
    expect(parseHoursToMinutes("   ")).toBeNull();
    expect(parseHoursToMinutes("0")).toBeNull();
    expect(parseHoursToMinutes("-1")).toBeNull();
    expect(parseHoursToMinutes("abc")).toBeNull();
  });
});

describe("minutesToHoursLabel", () => {
  it("120 min -> '2'", () => {
    expect(minutesToHoursLabel(120)).toBe("2");
  });

  it("60 min -> '1'", () => {
    expect(minutesToHoursLabel(60)).toBe("1");
  });

  it("90 min -> '1,5'", () => {
    expect(minutesToHoursLabel(90)).toBe("1,5");
  });

  it("45 min -> '0,75'", () => {
    expect(minutesToHoursLabel(45)).toBe("0,75");
  });

  it("30 min -> '0,5'", () => {
    expect(minutesToHoursLabel(30)).toBe("0,5");
  });

  it("ida e volta: 90 min -> '1,5' -> 90 min", () => {
    expect(parseHoursToMinutes(minutesToHoursLabel(90))).toBe(90);
  });
});
