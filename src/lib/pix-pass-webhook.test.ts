/**
 * Caixa Extra — testes da migração do webhook (gatilho + consulta ao PSP
 * + baixa/settle).
 *
 * Cobre o `processPixWebhookEvent` (o núcleo testável da rota
 * `pix-pass-webhook.$provider.$branchId`): a entrega localiza o passe, a
 * prova vem da API oficial do PSP (fetch mockado) e a baixa é idempotente
 * via `settle_pix_pass`. O `admin` é falso, em memória — nenhum teste
 * toca na rede nem no banco real.
 *
 * Casos: pago no PSP → applied com `settled_by=webhook`; mesmo txid duas
 * vezes → segunda é duplicate e o settle só roda uma vez; payload
 * forjado (PSP diz não pago / valor divergente) → ignored sem baixa;
 * Mercado Pago sem txid no evento → lookup pelo id da cobrança; estorno
 * confirmado → applied; passe não localizado → ignored sem consultar o
 * PSP; PSP lento → `error` pelo teto de 5 s, sem baixa; claim perdido
 * com o passe já pago → duplicate.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  processPixWebhookEvent,
  PIX_WEBHOOK_VERIFY_TIMEOUT_MS,
  type BranchPixConfigRow,
  type PixPassRow,
} from "./pix-pass.server";
import type { NormalizedPixEvent } from "./pix-psp";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Admin falso (supabase em memória): from()/rpc() com a mesma superfície
// usada pelo motor. O settle vira o passe para `paid` na loja, para a
// segunda entrega do mesmo txid encontrar o passe já baixado.
// ---------------------------------------------------------------------------

type RpcHandler = (args: Record<string, unknown>) => unknown;

type RpcCall = { name: string; args: Record<string, unknown> };

class FakeQuery {
  private filters: Array<(row: Record<string, unknown>) => boolean> = [];

  constructor(
    private readonly table: string,
    private readonly store: Record<string, Array<Record<string, unknown>>>,
  ) {}

  select(_cols: string): this {
    return this;
  }

  eq(col: string, value: unknown): this {
    this.filters.push((row) => row[col] === value);
    return this;
  }

  private rows(): Array<Record<string, unknown>> {
    return (this.store[this.table] ?? []).filter((row) =>
      this.filters.every((filter) => filter(row)),
    );
  }

  async maybeSingle() {
    return { data: this.rows()[0] ?? null, error: null };
  }
}

function makeFakeAdmin(input: {
  passes?: PixPassRow[];
  configs?: BranchPixConfigRow[];
  claimWins?: boolean;
}) {
  const store: Record<string, Array<Record<string, unknown>>> = {
    wifi_paid_passes: [...(input.passes ?? [])] as unknown as Array<Record<string, unknown>>,
    branch_pix_configs: [...(input.configs ?? [])] as unknown as Array<Record<string, unknown>>,
  };
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const claimWins = input.claimWins ?? true;
  const admin = {
    _store: store,
    rpcCalls,
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (name === "claim_pix_pass_psp_sync") {
        if (!claimWins) {
          // Concorrente baixou entre a leitura e o claim: o passe vira
          // pago na loja antes do re-ler do motor.
          const row = store["wifi_paid_passes"]?.find((r) => r["txid"] === args["p_txid"]);
          if (row) {
            row["status"] = "paid";
            row["settled_by"] = "cron";
          }
        }
        return { data: claimWins, error: null };
      }
      if (name === "settle_pix_pass") {
        const row = store["wifi_paid_passes"]?.find((r) => r["txid"] === args["p_txid"]);
        if (row) {
          row["status"] = "paid";
          row["paid_at"] = args["p_paid_at"];
          row["settled_by"] = args["p_settled_by"];
          row["expires_at"] = "2026-12-06T14:00:00.000Z";
        }
        return {
          data: { result: "applied", expires_at: "2026-12-06T14:00:00.000Z" },
          error: null,
        };
      }
      if (name === "refund_pix_pass") {
        const row = store["wifi_paid_passes"]?.find(
          (r) => r["psp_payment_id"] === args["p_psp_payment_id"],
        );
        if (row) row["status"] = "refunded";
        return { data: { result: "applied" }, error: null };
      }
      return { data: null, error: { message: `rpc ${name} sem mock` } };
    },
    from: (table: string) => new FakeQuery(table, store),
  };
  return admin as any;
}

function mockFetch(handler: (url: string) => { ok: boolean; status: number; body: unknown }) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const result = handler(url);
    return {
      ok: result.ok,
      status: result.status,
      json: async () => result.body,
    };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls };
}

const BRANCH_ID = "11111111-2222-3333-4444-555555555555";
const TXID = "MT11A1B2C3D4E5F6A1B2C3D4";

function pendingPass(overrides: Partial<PixPassRow> = {}): PixPassRow {
  return {
    id: "pass-1",
    company_id: "company-1",
    branch_id: BRANCH_ID,
    plan_id: "plan-1",
    plan_name: "Help-Me!",
    duration_minutes: 30,
    download_kbps: 10000,
    upload_kbps: 5000,
    amount_cents: 1990,
    psp_provider: "asaas",
    psp_payment_id: "pay_123",
    txid: TXID,
    last_psp_sync_at: null,
    pix_payload: "000201PIX",
    pix_qr_image: null,
    status: "pending",
    mac_address: "AA:BB:CC:DD:EE:FF",
    ip_address: "192.168.0.10",
    device_type: "android",
    rescue_code: null,
    rescue_code_used_at: null,
    grace_granted_at: null,
    grace_count: 0,
    paid_at: null,
    expires_at: null,
    qr_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    refunded_at: null,
    settled_by: null,
    created_at: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  };
}

function activeConfig(overrides: Partial<BranchPixConfigRow> = {}): BranchPixConfigRow {
  return {
    id: "config-1",
    company_id: "company-1",
    branch_id: BRANCH_ID,
    psp_provider: "asaas",
    // Token em claro: decryptSecret devolve como está (legado tolerado).
    access_token_encrypted: "token-teste",
    webhook_token_encrypted: "segredo-webhook",
    lynxpix_webhook_secret_encrypted: null,
    pix_key: null,
    status: "active",
    ...overrides,
  };
}

function asaasEvent(overrides: Partial<NormalizedPixEvent> = {}): NormalizedPixEvent {
  return {
    pspPaymentId: "pay_123",
    txid: TXID,
    amountCents: 1990,
    status: "paid",
    rawEventType: "PAYMENT_RECEIVED",
    ...overrides,
  };
}

function asaasPaidBody() {
  return {
    id: "pay_123",
    status: "RECEIVED",
    value: 19.9,
    externalReference: TXID,
    paymentDate: "2026-12-06T10:30:00.000-03:00",
  };
}

describe("processPixWebhookEvent × Asaas", () => {
  it("pago no Asaas → applied, com consulta à API e settled_by=webhook", async () => {
    const { calls } = mockFetch((url) => {
      expect(url).toBe("https://api.asaas.com/v3/payments/pay_123");
      return { ok: true, status: 200, body: asaasPaidBody() };
    });
    const admin = makeFakeAdmin({ passes: [pendingPass()], configs: [activeConfig()] });
    const result = await processPixWebhookEvent(admin, "asaas", asaasEvent());
    expect(result).toBe("applied");
    expect(calls).toHaveLength(1);
    const settle = admin.rpcCalls.find((c: RpcCall) => c.name === "settle_pix_pass");
    expect(settle?.args).toMatchObject({ p_txid: TXID, p_settled_by: "webhook" });
  });

  it("mesmo txid duas vezes → segunda é duplicate e o settle só roda uma vez", async () => {
    mockFetch(() => ({ ok: true, status: 200, body: asaasPaidBody() }));
    const admin = makeFakeAdmin({ passes: [pendingPass()], configs: [activeConfig()] });
    const first = await processPixWebhookEvent(admin, "asaas", asaasEvent());
    const second = await processPixWebhookEvent(admin, "asaas", asaasEvent());
    expect(first).toBe("applied");
    expect(second).toBe("duplicate");
    expect(admin.rpcCalls.filter((c: RpcCall) => c.name === "settle_pix_pass")).toHaveLength(1);
    // A loja só tem um passe pago — nenhuma segunda baixa aconteceu.
    expect(admin._store["wifi_paid_passes"].filter((p: Record<string, unknown>) => p["status"] === "paid")).toHaveLength(1);
  });

  it("payload diz pago mas o PSP diz não pago → ignored, sem baixa", async () => {
    mockFetch(() => ({
      ok: true,
      status: 200,
      body: { ...asaasPaidBody(), status: "PENDING" },
    }));
    const admin = makeFakeAdmin({ passes: [pendingPass()], configs: [activeConfig()] });
    const result = await processPixWebhookEvent(admin, "asaas", asaasEvent());
    expect(result).toBe("ignored");
    expect(admin.rpcCalls.some((c: RpcCall) => c.name === "settle_pix_pass")).toBe(false);
  });

  it("valor divergente no PSP → ignored, sem baixa", async () => {
    mockFetch(() => ({
      ok: true,
      status: 200,
      body: { ...asaasPaidBody(), value: 10.0 },
    }));
    const admin = makeFakeAdmin({ passes: [pendingPass()], configs: [activeConfig()] });
    const result = await processPixWebhookEvent(admin, "asaas", asaasEvent());
    expect(result).toBe("ignored");
    expect(admin.rpcCalls.some((c: RpcCall) => c.name === "settle_pix_pass")).toBe(false);
  });

  it("passe não localizado → ignored, sem consultar o PSP", async () => {
    const { calls } = mockFetch(() => {
      throw new Error("não deveria consultar o PSP");
    });
    const admin = makeFakeAdmin({ passes: [], configs: [activeConfig()] });
    const result = await processPixWebhookEvent(admin, "asaas", asaasEvent());
    expect(result).toBe("ignored");
    expect(calls).toHaveLength(0);
  });

  it("PSP lento → error pelo teto de 5 s, sem baixa", async () => {
    // O fetch nunca resolve: o race do motor rejeita no timeout.
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    const admin = makeFakeAdmin({ passes: [pendingPass()], configs: [activeConfig()] });
    const result = await processPixWebhookEvent(admin, "asaas", asaasEvent(), {
      verifyTimeoutMs: 10,
    });
    expect(result).toBe("error");
    expect(admin.rpcCalls.some((c: RpcCall) => c.name === "settle_pix_pass")).toBe(false);
  });

  it("o teto padrão do webhook é 5 s (resposta ao PSP < 10 s no pior caso)", () => {
    expect(PIX_WEBHOOK_VERIFY_TIMEOUT_MS).toBe(5000);
  });

  it("claim perdido com o passe já pago → duplicate, sem segunda baixa", async () => {
    mockFetch(() => ({ ok: true, status: 200, body: asaasPaidBody() }));
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      configs: [activeConfig()],
      claimWins: false,
    });
    const result = await processPixWebhookEvent(admin, "asaas", asaasEvent());
    expect(result).toBe("duplicate");
    expect(admin.rpcCalls.some((c: RpcCall) => c.name === "settle_pix_pass")).toBe(false);
  });

  it("evento de estorno confirmado no PSP → applied e refund marcado", async () => {
    mockFetch(() => ({
      ok: true,
      status: 200,
      body: { ...asaasPaidBody(), status: "REFUNDED" },
    }));
    const admin = makeFakeAdmin({
      passes: [pendingPass({ status: "paid" })],
      configs: [activeConfig()],
    });
    const result = await processPixWebhookEvent(
      admin,
      "asaas",
      asaasEvent({ status: "refunded", rawEventType: "PAYMENT_REFUNDED" }),
    );
    expect(result).toBe("applied");
    expect(admin.rpcCalls.some((c: RpcCall) => c.name === "refund_pix_pass")).toBe(true);
    expect(admin._store.wifi_paid_passes[0]["status"]).toBe("refunded");
  });
});

describe("processPixWebhookEvent × Mercado Pago", () => {
  it("evento sem txid → localiza pelo id da cobrança e baixa", async () => {
    const { calls } = mockFetch((url) => {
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
    const admin = makeFakeAdmin({
      passes: [
        pendingPass({
          psp_provider: "mercadopago",
          psp_payment_id: "987654321",
          txid: "TXID-MP-1",
          amount_cents: 1000,
        }),
      ],
      configs: [activeConfig({ psp_provider: "mercadopago", access_token_encrypted: "APP_USR-123" })],
    });
    const result = await processPixWebhookEvent(admin, "mercadopago", {
      pspPaymentId: "987654321",
      txid: null,
      amountCents: null,
      status: "pending",
      rawEventType: "payment",
    });
    expect(result).toBe("applied");
    expect(calls).toHaveLength(1);
    const settle = admin.rpcCalls.find((c: RpcCall) => c.name === "settle_pix_pass");
    expect(settle?.args).toMatchObject({ p_txid: "TXID-MP-1", p_settled_by: "webhook" });
  });
});

describe("processPixWebhookEvent × LynxPix", () => {
  it("pago na LynxPix → applied, sem exigir txid na consulta (limitação B6)", async () => {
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
    const admin = makeFakeAdmin({
      passes: [
        pendingPass({
          psp_provider: "lynxpix",
          psp_payment_id: "chg_123",
          txid: "MTF5AA7E28550CCAEC687AA418",
        }),
      ],
      configs: [activeConfig({ psp_provider: "lynxpix", access_token_encrypted: "lynx_live_abc" })],
    });
    const result = await processPixWebhookEvent(admin, "lynxpix", {
      pspPaymentId: "chg_123",
      txid: "MTF5AA7E28550CCAEC687AA418",
      amountCents: 1990,
      status: "paid",
      rawEventType: "charge.paid",
    });
    expect(result).toBe("applied");
    const settle = admin.rpcCalls.find((c: RpcCall) => c.name === "settle_pix_pass");
    expect(settle?.args).toMatchObject({
      p_txid: "MTF5AA7E28550CCAEC687AA418",
      p_settled_by: "webhook",
    });
  });
});
