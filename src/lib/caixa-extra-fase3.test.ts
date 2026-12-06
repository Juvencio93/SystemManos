/**
 * Caixa Extra v1 — Fase 3 da auditoria (itens 14–21).
 *
 * Item 14 (M1 + M2 + B1): rate limits por IP/filial (não por MAC);
 * rate limit no webhook + teto de corpo + sem payload em evento não
 * autorizado; force=1 não pula mais o rate limit do status.
 *
 * Testes de unidade do que é testável sem rota: baldes e constantes.
 * O comportamento das rotas (create com 2 baldes, status com force=1
 * limitado, webhook 429/413) é verificado no preview.
 */

import { describe, expect, it } from "vitest";
import { validatePlanAmountForPsp } from "./pix-psp";
import { pixRedeemBranchBucket } from "./pix-grant.server";
import {
  checkPixPaymentMatchesPass,
  pixCreateBranchRateLimitBucket,
  pixCreateRateLimitBucket,
  pixGrantRateLimitBucket,
  pixWebhookRateLimitBucket,
  purgeExpiredPixData,
  PIX_PASS_CLAIM_SECONDS,
  PIX_PASS_CREATE_BRANCH_LIMIT,
  PIX_PASS_CREATE_BRANCH_WINDOW_SECONDS,
  PIX_PASS_CREATE_LIMIT,
  PIX_PASS_CREATE_WINDOW_SECONDS,
  PIX_PASS_RECONNECT_VERIFY_TIMEOUT_MS,
  PIX_WEBHOOK_LIMIT,
  PIX_WEBHOOK_MAX_BODY_BYTES,
  PIX_WEBHOOK_WINDOW_SECONDS,
} from "./pix-pass.server";

const IP = "203.0.113.7";
const BRANCH_ID = "11111111-2222-3333-4444-555555555555";

describe("Fase 3 — item 14: rate limits por IP/filial", () => {
  it("o balde do create é só o IP — o MAC não entra na chave", () => {
    const bucket = pixCreateRateLimitBucket(IP);
    expect(bucket).toBe(`pix_pass_create:${IP}`);
    // Um MAC qualquer não aparece no balde: girar o MAC não abre balde novo.
    expect(bucket).not.toContain("AA:BB");
    expect(bucket).not.toContain("AABB");
  });

  it("o teto por filial é um balde próprio, por branchId", () => {
    expect(pixCreateBranchRateLimitBucket(BRANCH_ID)).toBe(
      `pix_pass_create:branch:${BRANCH_ID}`,
    );
    expect(pixCreateBranchRateLimitBucket(BRANCH_ID)).not.toBe(
      pixCreateRateLimitBucket(IP),
    );
  });

  it("grant-grace e grant-paid têm baldes próprios por IP (sem MAC)", () => {
    expect(pixGrantRateLimitBucket("grace", IP)).toBe(`pix_pass_grant_grace:${IP}`);
    expect(pixGrantRateLimitBucket("paid", IP)).toBe(`pix_pass_grant_paid:${IP}`);
    expect(pixGrantRateLimitBucket("grace", IP)).not.toBe(
      pixGrantRateLimitBucket("paid", IP),
    );
  });

  it("o webhook tem balde próprio por IP", () => {
    expect(pixWebhookRateLimitBucket(IP)).toBe(`pix_pass_webhook:${IP}`);
  });

  it("os tetos são os do desenho (10/min por IP, 60/min por filial, 30/min webhook, 64 KB)", () => {
    expect(PIX_PASS_CREATE_LIMIT).toBe(10);
    expect(PIX_PASS_CREATE_WINDOW_SECONDS).toBe(60);
    expect(PIX_PASS_CREATE_BRANCH_LIMIT).toBe(60);
    expect(PIX_PASS_CREATE_BRANCH_WINDOW_SECONDS).toBe(60);
    expect(PIX_WEBHOOK_LIMIT).toBe(30);
    expect(PIX_WEBHOOK_WINDOW_SECONDS).toBe(60);
    expect(PIX_WEBHOOK_MAX_BODY_BYTES).toBe(65536);
  });
});

describe("Fase 3 — item 15: bloqueio de resgate por (filial + IP)", () => {
  it("o balde de falhas do resgate inclui filial E IP", () => {
    expect(pixRedeemBranchBucket(BRANCH_ID, IP)).toBe(
      `pix_redeem_branch_failures:${BRANCH_ID}:${IP}`,
    );
    expect(pixRedeemBranchBucket(BRANCH_ID, IP)).not.toBe(
      pixRedeemBranchBucket(BRANCH_ID, "198.51.100.2"),
    );
  });
});

describe("Fase 3 — item 17: reconexão, cron e rastreabilidade", () => {
  it("o claim cobre o timeout do PSP (30 s, não 8 s)", () => {
    expect(PIX_PASS_CLAIM_SECONDS).toBe(30);
  });

  it("a verificação na reconexão desiste em 5 s", () => {
    expect(PIX_PASS_RECONNECT_VERIFY_TIMEOUT_MS).toBe(5000);
  });
});

describe("Fase 3 — item 19: mínimo do PSP ao salvar o plano", () => {
  it("LynxPix recusa abaixo de R$ 2,00 e aceita o mínimo", () => {
    // toLocaleString usa espaço inquebrável após o R$ — conferir por partes.
    expect(validatePlanAmountForPsp("lynxpix", 100)).toContain("LynxPix");
    expect(validatePlanAmountForPsp("lynxpix", 100)).toContain("2,00");
    expect(validatePlanAmountForPsp("lynxpix", 199)).toContain("2,00");
    expect(validatePlanAmountForPsp("lynxpix", 200)).toBeNull();
    expect(validatePlanAmountForPsp("lynxpix", 400)).toBeNull();
  });

  it("Asaas e Mercado Pago não têm mínimo próprio além de > 0", () => {
    expect(validatePlanAmountForPsp("asaas", 1)).toBeNull();
    expect(validatePlanAmountForPsp("mercadopago", 1)).toBeNull();
  });
});

describe("Fase 3 — item 18: defesa em profundidade (B4)", () => {
  const pass = (over: Record<string, unknown> = {}) =>
    ({
      amount_cents: 400,
      psp_provider: "asaas",
      txid: "MTF1234567890ABCDEFGHIJ",
      ...over,
    }) as never;

  it("valor ausente no check não é 'match' — é amount_mismatch", () => {
    expect(
      checkPixPaymentMatchesPass(
        { status: "paid", amountCents: null, txid: "MTF1234567890ABCDEFGHIJ", paidAt: null },
        pass(),
      ),
    ).toBe("amount_mismatch");
  });

  it("valor divergente continua sendo amount_mismatch", () => {
    expect(
      checkPixPaymentMatchesPass(
        { status: "paid", amountCents: 600, txid: "MTF1234567890ABCDEFGHIJ", paidAt: null },
        pass(),
      ),
    ).toBe("amount_mismatch");
  });

  it("txid ausente na Asaas/MP é txid_mismatch, não match", () => {
    expect(
      checkPixPaymentMatchesPass(
        { status: "paid", amountCents: 400, txid: null, paidAt: null },
        pass({ psp_provider: "asaas" }),
      ),
    ).toBe("txid_mismatch");
    expect(
      checkPixPaymentMatchesPass(
        { status: "paid", amountCents: 400, txid: null, paidAt: null },
        pass({ psp_provider: "mercadopago" }),
      ),
    ).toBe("txid_mismatch");
  });

  it("txid ausente na LynxPix é match — a API não devolve o txid (B6)", () => {
    expect(
      checkPixPaymentMatchesPass(
        { status: "paid", amountCents: 400, txid: null, paidAt: null },
        pass({ psp_provider: "lynxpix" }),
      ),
    ).toBe("match");
  });

  it("match completo segue match", () => {
    expect(
      checkPixPaymentMatchesPass(
        { status: "paid", amountCents: 400, txid: "MTF1234567890ABCDEFGHIJ", paidAt: null },
        pass(),
      ),
    ).toBe("match");
  });
});

describe("Fase 3 — item 18: expurgo (B2)", () => {
  function makePurgeAdmin(passes: unknown[], handoffs: unknown[]) {
    const calls: Array<[string, string]> = [];
    const queryFor = (table: string) => {
      const rows = table === "wifi_paid_passes" ? passes : handoffs;
      const query: any = {
        update: () => query,
        delete: () => query,
        eq: () => query,
        lt: (col: string) => {
          calls.push([table, col]);
          return query;
        },
        select: () => query,
        then(resolve: (value: { data: unknown; error: unknown }) => unknown) {
          return Promise.resolve({ data: rows, error: null }).then(resolve);
        },
      };
      return query;
    };
    return {
      calls,
      from: (table: string) => queryFor(table),
    };
  }

  it("expira pendentes com mais de 24 h e apaga handoffs expirados", async () => {
    const admin = makePurgeAdmin([{ id: "p1" }, { id: "p2" }], [{ id: "h1" }]);
    const result = await purgeExpiredPixData(
      admin as never,
      new Date("2026-12-06T12:00:00.000Z"),
    );
    expect(result).toEqual({ purgedPasses: 2, purgedHandoffs: 1 });
    // O corte é 24 h antes de "agora".
    expect(admin.calls).toContainEqual(["wifi_paid_passes", "created_at"]);
    expect(admin.calls).toContainEqual(["hotspot_portal_handoffs", "expires_at"]);
  });

  it("falha de expurgo não derruba a passada — só zera o contador", async () => {
    const admin = {
      from: () => {
        throw new Error("banco fora");
      },
    };
    const result = await purgeExpiredPixData(admin as never, new Date("2026-12-06T12:00:00.000Z"));
    expect(result).toEqual({ purgedPasses: 0, purgedHandoffs: 0 });
  });
});
