import { describe, expect, it } from "vitest";

import { resolvePaidMode, type PaidModeSchedule } from "./pix-paid-mode";

// 2026-12-07 é uma segunda-feira. Dezembro no Brasil é UTC-3 (sem DST):
// 12:00Z = 09:00 em America/Sao_Paulo; 20:00Z = 17:00; 10:00Z = 07:00.
const MONDAY_09H_SP = new Date("2026-12-07T12:00:00Z");
const MONDAY_17H_SP = new Date("2026-12-07T20:00:00Z");
const MONDAY_07H_SP = new Date("2026-12-07T10:00:00Z");
const MONDAY_08H_SP = new Date("2026-12-07T11:00:00Z");
const MONDAY_18H_SP = new Date("2026-12-07T21:00:00Z");

const BUSINESS_HOURS: PaidModeSchedule = {
  mon: { open: "08:00", close: "18:00" },
};

describe("resolvePaidMode", () => {
  it("manual true é sempre pago, mesmo dentro da janela", () => {
    expect(
      resolvePaidMode({ manualOverride: true, autoSchedule: BUSINESS_HOURS, now: MONDAY_09H_SP }),
    ).toBe("pago");
  });

  it("manual true sem agenda também é pago", () => {
    expect(resolvePaidMode({ manualOverride: true, autoSchedule: null, now: MONDAY_09H_SP })).toBe(
      "pago",
    );
  });

  it("sem agenda é sempre grátis", () => {
    expect(resolvePaidMode({ manualOverride: false, autoSchedule: null, now: MONDAY_09H_SP })).toBe(
      "gratis",
    );
    expect(resolvePaidMode({ manualOverride: false, autoSchedule: {}, now: MONDAY_09H_SP })).toBe(
      "gratis",
    );
  });

  it("dentro da janela é grátis", () => {
    expect(
      resolvePaidMode({
        manualOverride: false,
        autoSchedule: BUSINESS_HOURS,
        timezone: "America/Sao_Paulo",
        now: MONDAY_09H_SP,
      }),
    ).toBe("gratis");
  });

  it("fora da janela é pago (antes de abrir e depois de fechar)", () => {
    expect(
      resolvePaidMode({
        manualOverride: false,
        autoSchedule: BUSINESS_HOURS,
        timezone: "America/Sao_Paulo",
        now: MONDAY_07H_SP,
      }),
    ).toBe("pago");
    expect(
      resolvePaidMode({
        manualOverride: false,
        autoSchedule: BUSINESS_HOURS,
        timezone: "America/Sao_Paulo",
        now: MONDAY_18H_SP,
      }),
    ).toBe("pago");
  });

  it("abre na hora de abertura e fecha na hora de fechamento", () => {
    expect(
      resolvePaidMode({
        manualOverride: false,
        autoSchedule: BUSINESS_HOURS,
        timezone: "America/Sao_Paulo",
        now: MONDAY_08H_SP,
      }),
    ).toBe("gratis");
    expect(
      resolvePaidMode({
        manualOverride: false,
        autoSchedule: BUSINESS_HOURS,
        timezone: "America/Sao_Paulo",
        now: MONDAY_18H_SP,
      }),
    ).toBe("pago");
  });

  it("dia sem janela na agenda é pago", () => {
    // 2026-12-08 é terça-feira e a agenda só tem segunda.
    expect(
      resolvePaidMode({
        manualOverride: false,
        autoSchedule: BUSINESS_HOURS,
        timezone: "America/Sao_Paulo",
        now: new Date("2026-12-08T12:00:00Z"),
      }),
    ).toBe("pago");
  });

  describe("virada de dia (22:00–02:00)", () => {
    const OVERNIGHT: PaidModeSchedule = {
      mon: { open: "22:00", close: "02:00" },
    };
    const opts = {
      manualOverride: false,
      autoSchedule: OVERNIGHT,
      timezone: "America/Sao_Paulo",
    } as const;

    it("segunda às 23:00 é grátis (antes da meia-noite)", () => {
      // Segunda 23:00 SP = terça 02:00Z.
      expect(resolvePaidMode({ ...opts, now: new Date("2026-12-08T02:00:00Z") })).toBe("gratis");
    });

    it("segunda às 22:00 abre (limite de abertura inclusivo)", () => {
      expect(resolvePaidMode({ ...opts, now: new Date("2026-12-08T01:00:00Z") })).toBe("gratis");
    });

    it("terça às 01:00 é grátis (madrugada da janela de segunda)", () => {
      expect(resolvePaidMode({ ...opts, now: new Date("2026-12-08T04:00:00Z") })).toBe("gratis");
    });

    it("terça às 02:00 fecha (limite de fechamento exclusivo)", () => {
      expect(resolvePaidMode({ ...opts, now: new Date("2026-12-08T05:00:00Z") })).toBe("pago");
    });

    it("terça às 03:00 é pago", () => {
      expect(resolvePaidMode({ ...opts, now: new Date("2026-12-08T06:00:00Z") })).toBe("pago");
    });

    it("segunda às 21:00 é pago (antes de abrir)", () => {
      expect(resolvePaidMode({ ...opts, now: new Date("2026-12-08T00:00:00Z") })).toBe("pago");
    });

    it("sábado 22:00–02:00 cobre o domingo às 01:00", () => {
      // 2026-12-05 é sábado; domingo 01:00 SP = domingo 04:00Z.
      const weekend: PaidModeSchedule = { sat: { open: "22:00", close: "02:00" } };
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: weekend,
          timezone: "America/Sao_Paulo",
          now: new Date("2026-12-06T04:00:00Z"),
        }),
      ).toBe("gratis");
      // Domingo às 03:00 SP já passou da janela de sábado.
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: weekend,
          timezone: "America/Sao_Paulo",
          now: new Date("2026-12-06T06:00:00Z"),
        }),
      ).toBe("pago");
    });
  });

  describe("fuso horário", () => {
    it("mesmo instante, America/Sao_Paulo e UTC dão resultados diferentes", () => {
      // 2026-12-07T20:00:00Z = segunda 17:00 em SP (dentro) e 20:00 em UTC (fora).
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: BUSINESS_HOURS,
          timezone: "America/Sao_Paulo",
          now: MONDAY_17H_SP,
        }),
      ).toBe("gratis");
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: BUSINESS_HOURS,
          timezone: "UTC",
          now: MONDAY_17H_SP,
        }),
      ).toBe("pago");

      // 2026-12-07T10:00:00Z = segunda 07:00 em SP (fora) e 10:00 em UTC (dentro).
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: BUSINESS_HOURS,
          timezone: "America/Sao_Paulo",
          now: MONDAY_07H_SP,
        }),
      ).toBe("pago");
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: BUSINESS_HOURS,
          timezone: "UTC",
          now: MONDAY_07H_SP,
        }),
      ).toBe("gratis");
    });

    it("o fuso padrão é America/Sao_Paulo", () => {
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: BUSINESS_HOURS,
          now: MONDAY_17H_SP,
        }),
      ).toBe("gratis");
    });
  });

  describe("agenda inválida é fail-open (grátis)", () => {
    it("hora malformada", () => {
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: { mon: { open: "25:00", close: "18:00" } },
          timezone: "America/Sao_Paulo",
          now: MONDAY_09H_SP,
        }),
      ).toBe("gratis");
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: { mon: { open: "8:00", close: "18:00" } },
          timezone: "America/Sao_Paulo",
          now: MONDAY_09H_SP,
        }),
      ).toBe("gratis");
    });

    it("janela incompleta", () => {
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: { mon: { open: "08:00" } } as unknown as PaidModeSchedule,
          timezone: "America/Sao_Paulo",
          now: MONDAY_09H_SP,
        }),
      ).toBe("gratis");
    });

    it("fuso desconhecido", () => {
      expect(
        resolvePaidMode({
          manualOverride: false,
          autoSchedule: BUSINESS_HOURS,
          timezone: "Atlantis/Nowhere",
          now: MONDAY_09H_SP,
        }),
      ).toBe("gratis");
    });
  });
});
