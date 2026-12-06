/**
 * Caixa Extra — integração `verifyAndSettlePixPass × adapter` por PSP
 * (ordem do dono, 06/12): a baixa tem que funcionar independente do PSP
 * configurado. Até aqui só existiam unitários de `verifyPayment` com
 * fetch mockado — aqui o caminho inteiro é exercido: claim → consulta na
 * API oficial do PSP (fetch mockado) → match → RPC `settle_pix_pass`,
 * conferindo que a hora do pagamento do PSP (`paidAt`) chega à baixa.
 * O `admin` é falso, em memória — nenhum teste toca na rede nem no banco.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  verifyAndSettlePixPass,
  type BranchPixConfigRow,
  type PixPassRow,
} from "./pix-pass.server";

type MockFetchResult = { ok: boolean; status: number; body: unknown };
type MockFetchHandler = (url: string, init?: RequestInit) => MockFetchResult;

function mockFetch(handler: MockFetchHandler) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const result = handler(url, init);
    return {
      ok: result.ok,
      status: result.status,
      json: async () => result.body,
    };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function passRow(overrides: Partial<PixPassRow> = {}): PixPassRow {
  return {
    id: "pass-1",
    company_id: "company-1",
    branch_id: "branch-1",
    plan_id: "plan-1",
    plan_name: "Help-Me!",
    duration_minutes: 30,
    download_kbps: 10000,
    upload_kbps: 5000,
    amount_cents: 1990,
    psp_provider: "asaas",
    psp_payment_id: "pay_123",
    txid: "MTF-ASAAS-1",
    last_psp_sync_at: null,
    pix_payload: "pix-payload",
    pix_qr_image: null,
    status: "pending",
    mac_address: "AA:BB:CC:DD:EE:FF",
    ip_address: null,
    device_type: "android",
    rescue_code: null,
    rescue_code_used_at: null,
    grace_granted_at: null,
    grace_count: 0,
    qr_expires_at: null,
    paid_at: null,
    expires_at: null,
    refunded_at: null,
    settled_by: null,
    created_at: "2026-12-06T10:49:17.000Z",
    ...overrides,
  };
}

function configRow(overrides: Partial<BranchPixConfigRow> = {}): BranchPixConfigRow {
  return {
    id: "config-1",
    company_id: "company-1",
    branch_id: "branch-1",
    psp_provider: "asaas",
    // Texto claro: decryptSecret devolve como está (sem o marcador enc:v1:).
    access_token_encrypted: "token-asaas",
    webhook_token_encrypted: null,
    lynxpix_webhook_secret_encrypted: null,
    pix_key: null,
    status: "active",
    ...overrides,
  };
}

function fakeAdmin(config: BranchPixConfigRow | null) {
  const rpcCalls: Array<{ name: string; args: unknown }> = [];
  return {
    rpcCalls,
    admin: {
      from(_table: string) {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          async maybeSingle() {
            return { data: config, error: null };
          },
        };
      },
      async rpc(name: string, args: unknown) {
        rpcCalls.push({ name, args });
        if (name === "claim_pix_pass_psp_sync") return { data: true, error: null };
        if (name === "settle_pix_pass") {
          return {
            data: { result: "applied", expires_at: "2026-12-06T14:00:00.000Z" },
            error: null,
          };
        }
        return { data: null, error: null };
      },
    } as any,
  };
}

describe("verifyAndSettlePixPass × Asaas", () => {
  it("pago no Asaas → applied, com paidAt (paymentDate) na baixa", async () => {
    mockFetch((url) => {
      expect(url).toBe("https://api.asaas.com/v3/payments/pay_123");
      return {
        ok: true,
        status: 200,
        body: {
          id: "pay_123",
          status: "RECEIVED",
          value: 19.9,
          externalReference: "MTF-ASAAS-1",
          paymentDate: "2026-12-06T10:30:00.000-03:00",
        },
      };
    });
    const { admin, rpcCalls } = fakeAdmin(configRow());
    const outcome = await verifyAndSettlePixPass(admin, passRow(), { source: "cron" });
    expect(outcome).toEqual({ outcome: "applied", expiresAt: "2026-12-06T14:00:00.000Z" });
    const settle = rpcCalls.find((call) => call.name === "settle_pix_pass");
    expect(settle?.args).toEqual({
      p_txid: "MTF-ASAAS-1",
      p_psp_payment_id: "pay_123",
      p_amount_cents: 1990,
      p_paid_at: "2026-12-06T13:30:00.000Z",
      p_settled_by: "cron",
    });
  });

  it("valor divergente no Asaas → amount_mismatch, sem chamar a baixa", async () => {
    mockFetch(() => ({
      ok: true,
      status: 200,
      body: {
        id: "pay_123",
        status: "RECEIVED",
        value: 10.0,
        externalReference: "MTF-ASAAS-1",
        paymentDate: "2026-12-06T10:30:00.000-03:00",
      },
    }));
    const { admin, rpcCalls } = fakeAdmin(configRow());
    const outcome = await verifyAndSettlePixPass(admin, passRow(), { source: "cron" });
    expect(outcome).toEqual({ outcome: "not_verified", reason: "amount_mismatch" });
    expect(rpcCalls.some((call) => call.name === "settle_pix_pass")).toBe(false);
  });
});

describe("verifyAndSettlePixPass × Mercado Pago", () => {
  it("aprovado no MP → applied, com paidAt (date_approved) na baixa", async () => {
    mockFetch((url) => {
      expect(url).toBe("https://api.mercadopago.com/v1/payments/987654321");
      return {
        ok: true,
        status: 200,
        body: {
          id: 987654321,
          status: "approved",
          transaction_amount: 10,
          external_reference: "TXID-MP-1",
          date_approved: "2026-12-06T10:31:00.000-03:00",
        },
      };
    });
    const { admin, rpcCalls } = fakeAdmin(
      configRow({ psp_provider: "mercadopago", access_token_encrypted: "APP_USR-123" }),
    );
    const outcome = await verifyAndSettlePixPass(
      admin,
      passRow({
        psp_provider: "mercadopago",
        psp_payment_id: "987654321",
        txid: "TXID-MP-1",
        amount_cents: 1000,
      }),
      { source: "cron" },
    );
    expect(outcome).toEqual({ outcome: "applied", expiresAt: "2026-12-06T14:00:00.000Z" });
    const settle = rpcCalls.find((call) => call.name === "settle_pix_pass");
    expect(settle?.args).toEqual({
      p_txid: "TXID-MP-1",
      p_psp_payment_id: "987654321",
      p_amount_cents: 1000,
      p_paid_at: "2026-12-06T13:31:00.000Z",
      p_settled_by: "cron",
    });
  });
});

describe("verifyAndSettlePixPass × LynxPix", () => {
  it("pago na LynxPix → applied, sem exigir txid (limitação B6)", async () => {
    mockFetch((url) => {
      expect(url).toBe("https://lynxpix.cc/api/v1/pixQrCode/check?id=chg_123");
      return {
        ok: true,
        status: 200,
        body: {
          data: {
            id: "chg_123",
            status: "PAID",
            amount: 1990,
            paidAt: "2026-12-05T12:01:00.000Z",
          },
          error: null,
        },
      };
    });
    const { admin, rpcCalls } = fakeAdmin(
      configRow({ psp_provider: "lynxpix", access_token_encrypted: "lynx_live_abc" }),
    );
    const outcome = await verifyAndSettlePixPass(
      admin,
      passRow({
        psp_provider: "lynxpix",
        psp_payment_id: "chg_123",
        txid: "MTF5AA7E28550CCAEC687AA418",
      }),
      { source: "cron" },
    );
    expect(outcome).toEqual({ outcome: "applied", expiresAt: "2026-12-06T14:00:00.000Z" });
    const settle = rpcCalls.find((call) => call.name === "settle_pix_pass");
    expect(settle?.args).toEqual({
      p_txid: "MTF5AA7E28550CCAEC687AA418",
      p_psp_payment_id: "chg_123",
      p_amount_cents: 1990,
      p_paid_at: "2026-12-05T12:01:00.000Z",
      p_settled_by: "cron",
    });
  });
});

describe("verifyAndSettlePixPass × troca de PSP (GAP 1)", () => {
  it("config do PSP novo + passe do PSP antigo → config_unavailable, sem consultar o PSP", async () => {
    const { calls } = mockFetch(() => {
      throw new Error("não deveria consultar o PSP");
    });
    const { admin, rpcCalls } = fakeAdmin(
      configRow({ psp_provider: "lynxpix", access_token_encrypted: "lynx_live_abc" }),
    );
    const outcome = await verifyAndSettlePixPass(admin, passRow(), { source: "cron" });
    expect(outcome).toEqual({ outcome: "not_verified", reason: "config_unavailable" });
    expect(calls).toHaveLength(0);
    expect(rpcCalls.some((call) => call.name === "settle_pix_pass")).toBe(false);
  });
});
