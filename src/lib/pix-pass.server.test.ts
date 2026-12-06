/**
 * Caixa Extra v1 — testes do motor PIX (PR 2).
 *
 * Cobre: txid (26 chars, único), normalização de MAC, resposta pública de
 * status, conferência status+valor+txid na API do PSP (trava 2), claim
 * atômico de 8 s (webhook + polling simultâneos se serializam), baixa
 * idempotente (duplicado / pagamento tardio não libera) e estorno
 * (refunded confirmado na API revoga o passe).
 *
 * O `admin` é falso (em memória) e o HTTP do PSP é mockado com
 * `vi.stubGlobal("fetch")` — nenhum teste toca na rede nem no banco real.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkPixPaymentMatchesPass,
  claimPixPassSync,
  consumePixRateLimit,
  expirePixPassIfQrElapsed,
  generatePixTxid,
  getPixClientIp,
  isValidPixTxid,
  normalizePixMac,
  pixCreateBranchRateLimitBucket,
  pixCreateRateLimitBucket,
  pixGrantRateLimitBucket,
  pixRedeemRateLimitBucket,
  pixStatusRateLimitBucket,
  pixWebhookRateLimitBucket,
  resolvePaidPassBandwidth,
  toPublicPixPassStatus,
  verifyAndRefundPixPass,
  verifyAndSettlePixPass,
  type BranchPixConfigRow,
  type PixPassRow,
} from "./pix-pass.server";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Admin falso (supabase em memória): from()/rpc() com a mesma superfície
// usada pelo motor.
// ---------------------------------------------------------------------------

type RpcHandler = (args: Record<string, unknown>) => unknown;

class FakeQuery {
  private filters: Array<(row: Record<string, unknown>) => boolean> = [];
  private patch: Record<string, unknown> | null = null;
  private inserted: Record<string, unknown> | null = null;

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

  is(col: string, value: unknown): this {
    this.filters.push((row) => row[col] === value);
    return this;
  }

  update(patch: Record<string, unknown>): this {
    this.patch = patch;
    return this;
  }

  insert(row: Record<string, unknown>): this {
    this.inserted = { ...row, id: `fake-${Math.random().toString(36).slice(2)}` };
    return this;
  }

  private rows(): Array<Record<string, unknown>> {
    return (this.store[this.table] ?? []).filter((row) =>
      this.filters.every((filter) => filter(row)),
    );
  }

  async maybeSingle() {
    if (this.patch) {
      for (const row of this.rows()) Object.assign(row, this.patch);
    }
    if (this.inserted) {
      (this.store[this.table] ??= []).push(this.inserted);
      return { data: this.inserted, error: null };
    }
    return { data: this.rows()[0] ?? null, error: null };
  }

  async single() {
    const result = await this.maybeSingle();
    if (!result.data) return { data: null, error: { message: "not found" } };
    return result;
  }
}

function makeFakeAdmin(input: {
  passes?: PixPassRow[];
  configs?: BranchPixConfigRow[];
  hotspotConfigs?: Array<Record<string, unknown>>;
  rpcHandlers?: Record<string, RpcHandler>;
}) {
  const store: Record<string, Array<Record<string, unknown>>> = {
    wifi_paid_passes: [...(input.passes ?? [])] as unknown as Array<Record<string, unknown>>,
    branch_pix_configs: [...(input.configs ?? [])] as unknown as Array<Record<string, unknown>>,
    hotspot_configs: [...(input.hotspotConfigs ?? [])],
    wifi_pix_webhook_events: [],
  };
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const admin = {
    _store: store,
    rpcCalls,
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      const handler = input.rpcHandlers?.[name];
      if (handler) return { data: handler(args), error: null };
      if (name === "consume_portal_checkin_rate_limit") {
        return { data: true, error: null };
      }
      return { data: null, error: { message: `rpc ${name} sem mock` } };
    },
    from: (table: string) => new FakeQuery(table, store),
  };
  return admin;
}

function mockFetchJson(body: unknown, ok = true, status = 200) {
  const fetchMock = vi.fn(async (_input: unknown) => ({
    ok,
    status,
    json: async () => body,
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const BRANCH_ID = "11111111-2222-3333-4444-555555555555";
const TXID = "MT11A1B2C3D4E5F6A1B2C3D4";

function pendingPass(overrides: Partial<PixPassRow> = {}): PixPassRow {
  return {
    id: "pass-1",
    company_id: "company-1",
    branch_id: BRANCH_ID,
    plan_id: "plan-1",
    plan_name: "1 hora",
    duration_minutes: 60,
    download_kbps: 20000,
    upload_kbps: 10000,
    amount_cents: 500,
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
    pix_key: "chave@exemplo.com",
    status: "active",
    ...overrides,
  };
}

/** Admin pronto para verificar na API do Asaas (claim ganho + settle aplicado). */
function verifyingAdmin(pass: PixPassRow) {
  return makeFakeAdmin({
    passes: [pass],
    configs: [activeConfig()],
    rpcHandlers: {
      claim_pix_pass_psp_sync: () => true,
      settle_pix_pass: () => ({
        result: "applied",
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      }),
      refund_pix_pass: () => ({ result: "applied" }),
    },
  });
}

// ---------------------------------------------------------------------------
// txid / MAC / IP / baldes
// ---------------------------------------------------------------------------

describe("generatePixTxid", () => {
  it("gera 26 caracteres alfanuméricos com prefixo MT", () => {
    const txid = generatePixTxid(BRANCH_ID);
    expect(txid).toHaveLength(26);
    expect(txid.startsWith("MT")).toBe(true);
    expect(isValidPixTxid(txid)).toBe(true);
    expect(txid).toMatch(/^MT[0-9A-F]{24}$/);
  });

  it("nunca repete em 1000 gerações", () => {
    const seen = new Set(Array.from({ length: 1000 }, () => generatePixTxid(BRANCH_ID)));
    expect(seen.size).toBe(1000);
  });

  it("o prefixo por filial muda com a filial", () => {
    const other = generatePixTxid("aabbccdd-2222-3333-4444-555555555555");
    expect(other.slice(0, 4)).toBe("MTAA");
    expect(generatePixTxid(BRANCH_ID).slice(0, 4)).toBe("MT11");
  });

  it("rejeita txid fora do padrão BACEN", () => {
    expect(isValidPixTxid("curto")).toBe(false);
    expect(isValidPixTxid("MT11-com-hifen-e-espaco ")).toBe(false);
    expect(isValidPixTxid(null)).toBe(false);
  });
});

describe("normalizePixMac / getPixClientIp / baldes de rate limit", () => {
  it("normaliza o MAC para AA:BB:CC:DD:EE:FF", () => {
    expect(normalizePixMac("aa-bb-cc-dd-ee-ff")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizePixMac("aabbccddeeff")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizePixMac("AA:BB:CC:DD:EE:FF")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizePixMac("invalido")).toBeNull();
    expect(normalizePixMac(undefined)).toBeNull();
  });

  it("prefere o IP da Vercel e pega o primeiro do X-Forwarded-For", () => {
    const request = new Request("https://exemplo.com", {
      headers: {
        "x-vercel-forwarded-for": "203.0.113.1",
        "x-forwarded-for": "198.51.100.2, 10.0.0.1",
      },
    });
    expect(getPixClientIp(request)).toBe("203.0.113.1");
    const forwarded = new Request("https://exemplo.com", {
      headers: { "x-forwarded-for": "198.51.100.2, 10.0.0.1" },
    });
    expect(getPixClientIp(forwarded)).toBe("198.51.100.2");
  });

  it("separa os baldes por IP (create), por filial, por txid e por MAC (resgate)", () => {
    // Fase 3, item 14 (M1): o balde do create é por IP — o MAC gira e
    // não pode abrir balde novo.
    expect(pixCreateRateLimitBucket("1.2.3.4")).toBe("pix_pass_create:1.2.3.4");
    expect(pixCreateBranchRateLimitBucket(BRANCH_ID)).toBe(
      `pix_pass_create:branch:${BRANCH_ID}`,
    );
    expect(pixGrantRateLimitBucket("grace", "1.2.3.4")).toBe("pix_pass_grant_grace:1.2.3.4");
    expect(pixGrantRateLimitBucket("paid", "1.2.3.4")).toBe("pix_pass_grant_paid:1.2.3.4");
    expect(pixWebhookRateLimitBucket("1.2.3.4")).toBe("pix_pass_webhook:1.2.3.4");
    expect(pixStatusRateLimitBucket(TXID)).toBe(`pix_pass_status:${TXID}`);
    expect(pixRedeemRateLimitBucket("AA:BB:CC:DD:EE:FF")).toBe("pix_pass_redeem:AA:BB:CC:DD:EE:FF");
  });

  it("consumePixRateLimit usa a RPC do portal e falha aberto", async () => {
    const admin = makeFakeAdmin({});
    await expect(consumePixRateLimit(admin, "pix_pass_status:txid", 1, 2)).resolves.toBe(true);
    expect(admin.rpcCalls[0]).toEqual({
      name: "consume_portal_checkin_rate_limit",
      args: { p_bucket_key: "pix_pass_status:txid", p_limit: 1, p_window_seconds: 2 },
    });
    const failing = makeFakeAdmin({
      rpcHandlers: {
        consume_portal_checkin_rate_limit: () => {
          throw new Error("banco fora");
        },
      },
    });
    // A RPC que lança vira erro no cliente supabase falso; o motor trata
    // como fail-open no `consumePixRateLimit` real via try/catch do rpc.
    await expect(consumePixRateLimit(failing, "pix_pass_status:txid", 1, 2)).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Resposta pública de status
// ---------------------------------------------------------------------------

describe("toPublicPixPassStatus", () => {
  it("pending mostra segundos do QR e esconde o código de resgate", () => {
    const now = new Date("2026-12-05T12:00:00.000Z");
    const pass = pendingPass({
      qr_expires_at: "2026-12-05T12:05:00.000Z",
      rescue_code: "K7M9P2X4",
    });
    const status = toPublicPixPassStatus(pass, now);
    expect(status.qrSecondsLeft).toBe(300);
    expect(status.passSecondsLeft).toBe(0);
    expect(status.rescueCode).toBeNull();
  });

  it("paid mostra tempo restante; o código só vem com vínculo (Fase 1, A2)", () => {
    const now = new Date("2026-12-05T12:00:00.000Z");
    const pass = pendingPass({
      status: "paid",
      expires_at: "2026-12-05T13:00:00.000Z",
      rescue_code: "K7M9P2X4",
    });
    // Sem vínculo (só o txid), o código não volta — o txid está no QR e
    // no histórico do navegador.
    const status = toPublicPixPassStatus(pass, now);
    expect(status.passSecondsLeft).toBe(3600);
    expect(status.qrSecondsLeft).toBe(0);
    expect(status.rescueCode).toBeNull();
    // Com vínculo (handoff com o MAC do passe), o código volta.
    const linked = toPublicPixPassStatus(pass, now, { includeRescueCode: true });
    expect(linked.rescueCode).toBe("K7M9P2X4");
  });
});

describe("expirePixPassIfQrElapsed", () => {
  it("marca expired quando o QR passou de 10 min", async () => {
    const pass = pendingPass({
      qr_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    const admin = makeFakeAdmin({ passes: [pass] });
    const result = await expirePixPassIfQrElapsed(admin, pass);
    expect(result.status).toBe("expired");
  });

  it("não toca no passe com QR ainda válido", async () => {
    const pass = pendingPass();
    const admin = makeFakeAdmin({ passes: [pass] });
    const result = await expirePixPassIfQrElapsed(admin, pass);
    expect(result.status).toBe("pending");
  });
});

// ---------------------------------------------------------------------------
// Conferência status + valor + txid (pura)
// ---------------------------------------------------------------------------

describe("checkPixPaymentMatchesPass", () => {
  const pass = pendingPass();
  it("aceita paid com valor e txid exatos", () => {
    expect(checkPixPaymentMatchesPass({ status: "paid", amountCents: 500, txid: TXID }, pass)).toBe(
      "match",
    );
  });

  it("bloqueia valor divergente", () => {
    expect(checkPixPaymentMatchesPass({ status: "paid", amountCents: 499, txid: TXID }, pass)).toBe(
      "amount_mismatch",
    );
  });

  it("bloqueia txid diferente (pagamento de outra cobrança)", () => {
    expect(
      checkPixPaymentMatchesPass(
        { status: "paid", amountCents: 500, txid: "MT99OUTROTXID000000000000" },
        pass,
      ),
    ).toBe("txid_mismatch");
  });

  it("não libera pagamento ainda pendente", () => {
    expect(
      checkPixPaymentMatchesPass({ status: "pending", amountCents: 500, txid: TXID }, pass),
    ).toBe("not_paid");
  });
});

// ---------------------------------------------------------------------------
// verifyAndSettlePixPass — webhook/polling com prova na API do PSP
// ---------------------------------------------------------------------------

describe("verifyAndSettlePixPass", () => {
  it("paid + valor + txid exatos → applied (baixa idempotente)", async () => {
    const pass = pendingPass();
    const admin = verifyingAdmin(pass);
    const fetchMock = mockFetchJson({
      id: "pay_123",
      status: "RECEIVED",
      value: 5.0,
      externalReference: TXID,
    });
    const outcome = await verifyAndSettlePixPass(admin, pass);
    expect(outcome).toEqual({
      outcome: "applied",
      expiresAt: expect.any(String),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://api.asaas.com/v3/payments/pay_123");
    expect(admin.rpcCalls.map((call) => call.name)).toEqual([
      "claim_pix_pass_psp_sync",
      "settle_pix_pass",
    ]);
    expect(admin.rpcCalls[1]?.args).toEqual({
      p_txid: TXID,
      p_psp_payment_id: "pay_123",
      p_amount_cents: 500,
      p_paid_at: null,
      p_settled_by: null,
    });
  });

  it("Fase 3 (B11): a hora do pagamento do PSP vai para a baixa (p_paid_at)", async () => {
    const pass = pendingPass({ psp_provider: "lynxpix", psp_payment_id: "chg_123", amount_cents: 400 });
    const admin = makeFakeAdmin({
      passes: [pass],
      configs: [activeConfig({ psp_provider: "lynxpix" })],
      rpcHandlers: {
        claim_pix_pass_psp_sync: () => true,
        settle_pix_pass: () => ({
          result: "applied",
          expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        }),
        refund_pix_pass: () => ({ result: "applied" }),
      },
    });
    mockFetchJson({
      data: {
        id: "chg_123",
        status: "PAID",
        amount: 400,
        paidAt: "2026-12-05T12:01:00.000Z",
      },
      error: null,
    });
    const outcome = await verifyAndSettlePixPass(admin, pass);
    expect(outcome.outcome).toBe("applied");
    expect(admin.rpcCalls[1]?.args).toEqual({
      p_txid: TXID,
      p_psp_payment_id: "chg_123",
      p_amount_cents: 400,
      p_paid_at: "2026-12-05T12:01:00.000Z",
      p_settled_by: null,
    });
  });

  it("Fase 3 (M12): a origem da baixa vai para a RPC (p_settled_by)", async () => {
    const pass = pendingPass();
    const admin = verifyingAdmin(pass);
    mockFetchJson({
      id: "pay_123",
      status: "RECEIVED",
      value: 5.0,
      externalReference: TXID,
    });
    const outcome = await verifyAndSettlePixPass(admin, pass, { source: "cron" });
    expect(outcome.outcome).toBe("applied");
    expect(admin.rpcCalls[1]?.args).toEqual({
      p_txid: TXID,
      p_psp_payment_id: "pay_123",
      p_amount_cents: 500,
      p_paid_at: null,
      p_settled_by: "cron",
    });
  });

  it("Fase 3 (M10): PSP lento na reconexão desiste em 5 s sem travar (psp_timeout)", async () => {
    const pass = pendingPass();
    const admin = verifyingAdmin(pass);
    // O fetch nunca resolve rápido: responde só depois de 500 ms.
    const fetchMock = vi.fn(
      async () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, status: 200, json: async () => ({ status: "RECEIVED", value: 5.0 }) }), 500)),
    );
    vi.stubGlobal("fetch", fetchMock);
    const outcome = await verifyAndSettlePixPass(admin, pass, {
      source: "reconnect",
      verifyTimeoutMs: 10,
    });
    expect(outcome).toEqual({ outcome: "not_verified", reason: "psp_timeout" });
  });

  it("webhook + polling simultâneos: quem perde o claim não consulta o PSP", async () => {
    const pass = pendingPass();
    const admin = makeFakeAdmin({
      passes: [pass],
      configs: [activeConfig()],
      rpcHandlers: {
        claim_pix_pass_psp_sync: () => false,
        settle_pix_pass: () => ({ result: "applied" }),
      },
    });
    const fetchMock = mockFetchJson({ status: "RECEIVED", value: 5.0 });
    const outcome = await verifyAndSettlePixPass(admin, pass);
    expect(outcome).toEqual({ outcome: "not_verified", reason: "claim_lost" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(admin.rpcCalls.map((call) => call.name)).toEqual(["claim_pix_pass_psp_sync"]);
  });

  it("segunda baixa do mesmo pagamento vira duplicate, sem mudar nada", async () => {
    const pass = pendingPass();
    const admin = makeFakeAdmin({
      passes: [pass],
      configs: [activeConfig()],
      rpcHandlers: {
        claim_pix_pass_psp_sync: () => true,
        settle_pix_pass: () => ({ result: "duplicate" }),
      },
    });
    mockFetchJson({
      id: "pay_123",
      status: "CONFIRMED",
      value: 5.0,
      externalReference: TXID,
    });
    await expect(verifyAndSettlePixPass(admin, pass)).resolves.toEqual({
      outcome: "duplicate",
    });
  });

  it("valor divergente na API não dá baixa e não chama o settle", async () => {
    const pass = pendingPass();
    const admin = verifyingAdmin(pass);
    mockFetchJson({
      id: "pay_123",
      status: "RECEIVED",
      value: 4.99,
      externalReference: TXID,
    });
    const outcome = await verifyAndSettlePixPass(admin, pass);
    expect(outcome).toEqual({
      outcome: "not_verified",
      reason: "amount_mismatch",
    });
    expect(admin.rpcCalls.map((call) => call.name)).toEqual(["claim_pix_pass_psp_sync"]);
  });

  it("txid divergente na API não dá baixa (pagamento de outra cobrança)", async () => {
    const pass = pendingPass();
    const admin = verifyingAdmin(pass);
    mockFetchJson({
      id: "pay_123",
      status: "RECEIVED",
      value: 5.0,
      externalReference: "MT99OUTROTXID000000000000",
    });
    const outcome = await verifyAndSettlePixPass(admin, pass);
    expect(outcome).toEqual({
      outcome: "not_verified",
      reason: "txid_mismatch",
    });
    expect(admin.rpcCalls.map((call) => call.name)).toEqual(["claim_pix_pass_psp_sync"]);
  });

  it("pagamento tardio em passe expired NÃO libera", async () => {
    const pass = pendingPass({ status: "expired" });
    const admin = verifyingAdmin(pass);
    const fetchMock = mockFetchJson({ status: "RECEIVED", value: 5.0 });
    const outcome = await verifyAndSettlePixPass(admin, pass);
    expect(outcome).toEqual({ outcome: "ignored", reason: "status_expired" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(admin.rpcCalls).toHaveLength(0);
  });

  it("pagamento tardio em passe refunded NÃO libera", async () => {
    const pass = pendingPass({ status: "refunded" });
    const admin = verifyingAdmin(pass);
    const fetchMock = mockFetchJson({ status: "RECEIVED", value: 5.0 });
    const outcome = await verifyAndSettlePixPass(admin, pass);
    expect(outcome).toEqual({ outcome: "ignored", reason: "status_refunded" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("PSP fora do ar não dá baixa e não trava o polling", async () => {
    const pass = pendingPass();
    const admin = verifyingAdmin(pass);
    mockFetchJson({ message: "erro" }, false, 503);
    const outcome = await verifyAndSettlePixPass(admin, pass);
    expect(outcome).toEqual({
      outcome: "not_verified",
      reason: "psp_unavailable",
    });
    expect(admin.rpcCalls.map((call) => call.name)).toEqual(["claim_pix_pass_psp_sync"]);
  });

  it("estorno confirmado na API marca refunded em vez de dar baixa", async () => {
    const pass = pendingPass();
    const admin = verifyingAdmin(pass);
    mockFetchJson({
      id: "pay_123",
      status: "REFUNDED",
      value: 5.0,
      externalReference: TXID,
    });
    const outcome = await verifyAndSettlePixPass(admin, pass);
    expect(outcome).toEqual({ outcome: "refunded" });
    expect(admin.rpcCalls.map((call) => call.name)).toEqual([
      "claim_pix_pass_psp_sync",
      "refund_pix_pass",
    ]);
  });

  it("sem PSP ativo na filial não há como confirmar", async () => {
    const pass = pendingPass();
    const admin = makeFakeAdmin({
      passes: [pass],
      configs: [activeConfig({ status: "error" })],
      rpcHandlers: { claim_pix_pass_psp_sync: () => true },
    });
    const fetchMock = mockFetchJson({ status: "RECEIVED", value: 5.0 });
    const outcome = await verifyAndSettlePixPass(admin, pass);
    expect(outcome).toEqual({
      outcome: "not_verified",
      reason: "config_unavailable",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("claimPixPassSync", () => {
  it("devolve o que a RPC devolver", async () => {
    const admin = makeFakeAdmin({
      rpcHandlers: { claim_pix_pass_psp_sync: () => true },
    });
    await expect(claimPixPassSync(admin, TXID)).resolves.toBe(true);
    expect(admin.rpcCalls[0]).toEqual({
      name: "claim_pix_pass_psp_sync",
      args: { p_txid: TXID },
    });
  });
});

// ---------------------------------------------------------------------------
// verifyAndRefundPixPass — estorno revoga
// ---------------------------------------------------------------------------

describe("verifyAndRefundPixPass", () => {
  it("API confirma refunded → passe refunded", async () => {
    const pass = pendingPass({ status: "paid" });
    const admin = verifyingAdmin(pass);
    mockFetchJson({
      id: "pay_123",
      status: "REFUNDED",
      value: 5.0,
      externalReference: TXID,
    });
    await expect(verifyAndRefundPixPass(admin, pass)).resolves.toEqual({
      outcome: "refunded",
    });
    expect(admin.rpcCalls.map((call) => call.name)).toEqual([
      "claim_pix_pass_psp_sync",
      "refund_pix_pass",
    ]);
    expect(admin.rpcCalls[1]?.args).toEqual({
      p_psp_payment_id: "pay_123",
      p_psp_provider: "asaas",
    });
  });

  it("API diz que continua pago → não revoga", async () => {
    const pass = pendingPass({ status: "paid" });
    const admin = verifyingAdmin(pass);
    mockFetchJson({
      id: "pay_123",
      status: "RECEIVED",
      value: 5.0,
      externalReference: TXID,
    });
    const outcome = await verifyAndRefundPixPass(admin, pass);
    expect(outcome).toEqual({
      outcome: "not_verified",
      reason: "not_refunded",
    });
    expect(admin.rpcCalls.map((call) => call.name)).toEqual(["claim_pix_pass_psp_sync"]);
  });

  it("estorno duplicado (já refunded) vira duplicate", async () => {
    const pass = pendingPass({ status: "paid" });
    const admin = makeFakeAdmin({
      passes: [pass],
      configs: [activeConfig()],
      rpcHandlers: {
        claim_pix_pass_psp_sync: () => true,
        refund_pix_pass: () => ({ result: "duplicate" }),
      },
    });
    mockFetchJson({ id: "pay_123", status: "REFUNDED", value: 5.0 });
    await expect(verifyAndRefundPixPass(admin, pass)).resolves.toEqual({
      outcome: "duplicate",
    });
  });
});

// ---------------------------------------------------------------------------
// Velocidade resolvida do passe (snapshot)
// ---------------------------------------------------------------------------

describe("resolvePaidPassBandwidth", () => {
  it("usa a velocidade do plano quando informada", async () => {
    const admin = makeFakeAdmin({});
    await expect(
      resolvePaidPassBandwidth(admin, "company-1", BRANCH_ID, {
        download_kbps: 20000,
        upload_kbps: 10000,
      }),
    ).resolves.toEqual({ downloadKbps: 20000, uploadKbps: 10000 });
  });

  it("herda a banda da filial quando o plano deixa em branco", async () => {
    const admin = makeFakeAdmin({
      hotspotConfigs: [
        {
          company_id: "company-1",
          branch_id: BRANCH_ID,
          download_kbps: 50000,
          upload_kbps: 25000,
        },
      ],
    });
    await expect(
      resolvePaidPassBandwidth(admin, "company-1", BRANCH_ID, {
        download_kbps: null,
        upload_kbps: null,
      }),
    ).resolves.toEqual({ downloadKbps: 50000, uploadKbps: 25000 });
  });

  it("cai no padrão quando não há plano nem filial configurados", async () => {
    const admin = makeFakeAdmin({});
    await expect(
      resolvePaidPassBandwidth(admin, "company-1", BRANCH_ID, {
        download_kbps: null,
        upload_kbps: null,
      }),
    ).resolves.toEqual({ downloadKbps: 10000, uploadKbps: 3000 });
  });
});
