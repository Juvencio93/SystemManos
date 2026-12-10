/**
 * Caixa Extra v1 — testes do item 13 da auditoria (M16–M19, B10).
 *
 * Cobre a parte testável em servidor: M17 (próxima abertura do grátis —
 * os testes vivem em `pix-paid-mode.test.ts`) e M19 (o lead grátis é
 * recusado quando o modo virou pago no meio do preenchimento).
 *
 * M16 (texto do relógio na tela de sucesso), M18 (txid de referência nas
 * telas de sucesso/já-pago), M17 na tela de planos e B10 (aviso de 5 min)
 * são comportamento do componente do portal (`paid-portal.tsx`) — sem
 * harness de componente neste repo; a verificação é no preview + no
 * teste ao vivo (o fluxo pago só existe no Wi-Fi do Barão).
 */

import { describe, expect, it } from "vitest";

import { assertFreePortalMode } from "./pix-radius.server";
import type { PaidModeSchedule } from "./pix-paid-mode";

const BRANCH_ID = "00000000-0000-4000-8000-000000000002";
const COMPANY_ID = "00000000-0000-4000-8000-000000000001";

// Domingo 2026-12-06: 10:00 BRT = 13:00Z (grátis), 18:30 BRT = 21:30Z (pago).
const SUNDAY_FREE = new Date("2026-12-06T13:00:00Z");
const SUNDAY_PAID = new Date("2026-12-06T21:30:00Z");

const SCHEDULE: PaidModeSchedule = {
  sun: { open: "08:00", close: "18:00" },
  mon: { open: "08:00", close: "18:00" },
  tue: { open: "08:00", close: "18:00" },
  wed: { open: "08:00", close: "18:00" },
  thu: { open: "08:00", close: "18:00" },
  fri: { open: "08:00", close: "18:00" },
  sat: { open: "08:00", close: "13:00" },
};

function fakeAdmin(row: Record<string, unknown> | null, shouldThrow = false) {
  return {
    from: (table: string) => {
      if (shouldThrow) throw new Error("db down");
      if (table === "branches") {
        // resolveBillingUnit por id: id/company_id/is_headquarters.
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: BRANCH_ID, company_id: COMPANY_ID, is_headquarters: true },
                error: null,
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          // findBranchPixConfig: eq(company_id) + eq(branch_id).
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: row, error: null }),
            }),
          }),
        }),
      };
    },
  };
}

const sellableConfig = (overrides: Record<string, unknown> = {}) => ({
  status: "active",
  psp_provider: "lynxpix",
  access_token_encrypted: "enc:v1:test",
  manual_override: false,
  auto_schedule: SCHEDULE,
  timezone: "America/Sao_Paulo",
  ...overrides,
});

const TARGET = { kind: "branch", id: BRANCH_ID, companyId: COMPANY_ID };

describe("assertFreePortalMode (item 13/M19)", () => {
  it("recusa o lead com erro leigo quando o modo virou pago", async () => {
    await expect(
      assertFreePortalMode(fakeAdmin(sellableConfig()), TARGET, SUNDAY_PAID),
    ).rejects.toThrow("O Wi-Fi grátis acabou de encerrar — agora é pago.");
  });

  it("deixa passar dentro do horário grátis", async () => {
    await expect(
      assertFreePortalMode(fakeAdmin(sellableConfig()), TARGET, SUNDAY_FREE),
    ).resolves.toBeUndefined();
  });

  it("recusa também no override manual (pago 24h)", async () => {
    await expect(
      assertFreePortalMode(
        fakeAdmin(sellableConfig({ manual_override: true })),
        TARGET,
        SUNDAY_FREE,
      ),
    ).rejects.toThrow("O Wi-Fi grátis acabou de encerrar — agora é pago.");
  });

  it("fail-open: banco fora não trava o portal grátis", async () => {
    await expect(
      assertFreePortalMode(fakeAdmin(null, true), TARGET, SUNDAY_PAID),
    ).resolves.toBeUndefined();
  });

  it("sem config vendável é grátis e deixa passar", async () => {
    await expect(
      assertFreePortalMode(
        fakeAdmin(sellableConfig({ status: "error" })),
        TARGET,
        SUNDAY_PAID,
      ),
    ).resolves.toBeUndefined();
  });
});
