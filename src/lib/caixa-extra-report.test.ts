/**
 * Caixa Extra — relatório de vendas por filial.
 *
 * O `admin` é falso (em memória). Nenhum teste toca na rede nem no banco real.
 * Datas em UTC; o fuso da filial é America/Sao_Paulo (UTC-3).
 */

import { describe, expect, it } from "vitest";

import {
  countAxisTicks,
  salesAxisTicks,
  summarizeCaixaExtraSalesReport,
} from "./caixa-extra-report";

// 06/12/2026 12:00 em São Paulo = 15:00 UTC.
const NOW = new Date("2026-12-06T15:00:00.000Z");

describe("summarizeCaixaExtraSalesReport", () => {
  it("agrega hoje/7d/30d, ticket médio, pico e séries", () => {
    const report = summarizeCaixaExtraSalesReport({
      now: NOW,
      timezone: "America/Sao_Paulo",
      passes: [
        { id: "pass-1", planName: "Help-Me!", paidAt: "2026-12-06T02:57:00.000Z" },
        { id: "pass-2", planName: "Xii Vai Demorar.", paidAt: "2026-12-05T14:00:00.000Z" },
        { id: "pass-3", planName: "É Rapidinho.", paidAt: "2026-12-05T15:30:00.000Z" },
        { id: "pass-4", planName: "Help-Me!", paidAt: "2026-11-20T12:00:00.000Z" },
        { id: "pass-5", planName: "Help-Me!", paidAt: "2026-10-01T12:00:00.000Z" },
      ],
      charges: [
        { passId: "pass-1", amountCents: 400, paidAt: "2026-12-06T02:57:00.000Z" },
        { passId: "pass-2", amountCents: 600, paidAt: "2026-12-05T14:00:00.000Z" },
        { passId: "pass-3", amountCents: 1000, paidAt: "2026-12-05T15:30:00.000Z" },
        { passId: "pass-4", amountCents: 400, paidAt: "2026-11-20T12:00:00.000Z" },
        { passId: "pass-5", amountCents: 400, paidAt: "2026-10-01T12:00:00.000Z" },
      ],
    });

    // Hoje (06/12): só a venda das 23:57 de 05/12 em UTC cai no dia 06/12
    // em São Paulo? Não: 02:57 UTC = 23:57 de 05/12 em SP — ontem.
    expect(report.revenueTodayCents).toBe(0);
    expect(report.salesToday).toBe(0);
    // 7 dias: pass-1 (05/12 SP), pass-2 e pass-3 (05/12 SP).
    expect(report.revenue7dCents).toBe(2000);
    expect(report.sales7d).toBe(3);
    // 30 dias: + pass-4 (20/11). pass-5 (01/10) fica fora.
    expect(report.revenue30dCents).toBe(2400);
    expect(report.sales30d).toBe(4);
    expect(report.averageTicketCents).toBe(600);

    // Pico: 05/12 SP tem 1 venda às 11h (14:00 UTC, R$ 6,00), 1 às 12h
    // (15:30 UTC, R$ 10,00) e 1 às 23h (02:57 UTC, R$ 4,00). Empate de
    // 1 venda em cada hora — vence 12h pela receita maior.
    expect(report.peakHour).toEqual({ hour: 12, sales: 1, revenueCents: 1000 });

    // Série diária: 7 dias terminando em 06/12; 05/12 tem 3 vendas.
    expect(report.dailySeries).toHaveLength(7);
    expect(report.dailySeries[6]).toEqual({
      date: "2026-12-06",
      label: "06/12",
      revenueCents: 0,
      sales: 0,
    });
    expect(report.dailySeries[5]).toEqual({
      date: "2026-12-05",
      label: "05/12",
      revenueCents: 2000,
      sales: 3,
    });

    // Série por hora: 11h com 1, 12h com 1, 23h com 1, resto zero.
    expect(report.hourlySeries[11]).toEqual({ hour: 11, sales: 1, revenueCents: 600 });
    expect(report.hourlySeries[12]).toEqual({ hour: 12, sales: 1, revenueCents: 1000 });
    expect(report.hourlySeries[23]).toEqual({ hour: 23, sales: 1, revenueCents: 400 });
    expect(report.hourlySeries[0]).toEqual({ hour: 0, sales: 0, revenueCents: 0 });

    // Últimas vendas: a mais nova primeiro, com o nome do plano.
    expect(report.recentSales).toHaveLength(5);
    expect(report.recentSales[0]).toEqual({
      paidAt: "2026-12-06T02:57:00.000Z",
      planName: "Help-Me!",
      amountCents: 400,
      rescueCode: null,
      passId: "pass-1",
    });
    expect(report.recentSales[4]?.planName).toBe("Help-Me!");
  });

  it("leva o código de resgate para as últimas vendas", () => {
    const report = summarizeCaixaExtraSalesReport({
      now: NOW,
      timezone: "America/Sao_Paulo",
      passes: [
        { id: "pass-1", planName: "Help-Me!", paidAt: "2026-12-06T02:57:00.000Z", rescueCode: "3ZKMU8SR" },
      ],
      charges: [{ passId: "pass-1", amountCents: 400, paidAt: "2026-12-06T02:57:00.000Z" }],
    });
    expect(report.recentSales).toHaveLength(1);
    expect(report.recentSales[0]).toEqual({
      paidAt: "2026-12-06T02:57:00.000Z",
      planName: "Help-Me!",
      amountCents: 400,
      rescueCode: "3ZKMU8SR",
      passId: "pass-1",
    });
  });

  it("usa o paid_at do passe quando a cobrança não tem o campo", () => {
    const report = summarizeCaixaExtraSalesReport({
      now: NOW,
      timezone: "America/Sao_Paulo",
      passes: [{ id: "pass-1", planName: "Help-Me!", paidAt: "2026-12-05T14:00:00.000Z" }],
      charges: [{ passId: "pass-1", amountCents: 400, paidAt: null }],
    });
    expect(report.sales7d).toBe(1);
    expect(report.revenue7dCents).toBe(400);
  });

  it("ignora cobrança sem data e sem passe", () => {
    const report = summarizeCaixaExtraSalesReport({
      now: NOW,
      timezone: "America/Sao_Paulo",
      passes: [],
      charges: [{ passId: "pass-1", amountCents: 400, paidAt: null }],
    });
    expect(report.sales30d).toBe(0);
    expect(report.recentSales).toHaveLength(0);
  });

  it("sem vendas: zeros, pico nulo e séries zeradas", () => {
    const report = summarizeCaixaExtraSalesReport({
      now: NOW,
      timezone: "America/Sao_Paulo",
      passes: [],
      charges: [],
    });
    expect(report.revenueTodayCents).toBe(0);
    expect(report.salesToday).toBe(0);
    expect(report.averageTicketCents).toBe(0);
    expect(report.peakHour).toBeNull();
    expect(report.dailySeries).toHaveLength(7);
    expect(report.dailySeries.every((day) => day.sales === 0)).toBe(true);
    expect(report.hourlySeries).toHaveLength(24);
    expect(report.hourlySeries.every((bucket) => bucket.sales === 0)).toBe(true);
    expect(report.recentSales).toHaveLength(0);
  });

  it("eixo de receita: marcas a partir do maior valor vendido", () => {
    // Hoje o cliente vendeu no máximo R$ 4,00: R$ 0 / R$ 2 / R$ 4 — nada de
    // R$ 0/1/2/3/4.
    expect(salesAxisTicks(400)).toEqual([0, 200, 400]);
    // Com R$ 87,00 de máximo, o eixo vira R$ 0 / R$ 50 / R$ 100.
    expect(salesAxisTicks(8700)).toEqual([0, 5000, 10000]);
    // Com R$ 600,00: R$ 0 / R$ 200 / R$ 400 / R$ 600.
    expect(salesAxisTicks(60000)).toEqual([0, 20000, 40000, 60000]);
    expect(salesAxisTicks(0)).toEqual([0]);
  });

  it("eixo de contagem: inteiros de 0 até o máximo", () => {
    expect(countAxisTicks(0)).toEqual([0]);
    expect(countAxisTicks(1)).toEqual([0, 1]);
    expect(countAxisTicks(3)).toEqual([0, 1, 2, 3]);
  });

  it("desempata o pico por receita e depois pela hora mais cedo", () => {
    const report = summarizeCaixaExtraSalesReport({
      now: NOW,
      timezone: "America/Sao_Paulo",
      passes: [
        { id: "pass-1", planName: "Help-Me!", paidAt: "2026-12-05T13:00:00.000Z" },
        { id: "pass-2", planName: "É Rapidinho.", paidAt: "2026-12-05T18:00:00.000Z" },
      ],
      charges: [
        { passId: "pass-1", amountCents: 400, paidAt: "2026-12-05T13:00:00.000Z" },
        { passId: "pass-2", amountCents: 1000, paidAt: "2026-12-05T18:00:00.000Z" },
      ],
    });
    // 10h SP (13:00 UTC) e 15h SP (18:00 UTC) com 1 venda cada — vence 15h
    // pela receita maior.
    expect(report.peakHour).toEqual({ hour: 15, sales: 1, revenueCents: 1000 });
  });

  it("Fase 3 (B11): estornos aparecem como linha própria e não entram na receita", () => {
    const report = summarizeCaixaExtraSalesReport({
      now: NOW,
      timezone: "America/Sao_Paulo",
      passes: [
        { id: "pass-1", planName: "Help-Me!", paidAt: "2026-12-06T02:57:00.000Z" },
      ],
      charges: [
        { passId: "pass-1", amountCents: 400, paidAt: "2026-12-06T02:57:00.000Z" },
      ],
      refunds: [
        {
          refundedAt: "2026-12-05T20:00:00.000Z",
          planName: "Xii Vai Demorar.",
          amountCents: 600,
          passId: "pass-9",
        },
        {
          refundedAt: "2026-10-01T12:00:00.000Z",
          planName: "Help-Me!",
          amountCents: 400,
          passId: "pass-8",
        },
      ],
    });
    // A receita e as vendas só contam o passe pago — o estorno não entra.
    expect(report.revenue30dCents).toBe(400);
    expect(report.sales30d).toBe(1);
    // Só o estorno dos últimos 30 dias conta (o de 01/10 fica fora das
    // contagens, mas aparece na lista — igual às últimas vendas).
    expect(report.refunds30d).toBe(1);
    expect(report.refunds30dCents).toBe(600);
    expect(report.recentRefunds).toHaveLength(2);
    expect(report.recentRefunds[0]).toEqual({
      refundedAt: "2026-12-05T20:00:00.000Z",
      planName: "Xii Vai Demorar.",
      amountCents: 600,
      passId: "pass-9",
    });
    expect(report.recentRefunds[1]?.refundedAt).toBe("2026-10-01T12:00:00.000Z");
  });

  it("sem refunds, o relatório traz a lista vazia (compatível com chamadas antigas)", () => {
    const report = summarizeCaixaExtraSalesReport({
      now: NOW,
      timezone: "America/Sao_Paulo",
      passes: [],
      charges: [],
    });
    expect(report.refunds30d).toBe(0);
    expect(report.refunds30dCents).toBe(0);
    expect(report.recentRefunds).toEqual([]);
  });
});
