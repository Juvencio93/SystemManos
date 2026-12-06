import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsaasPixPspAdapter } from "./asaas.adapter";
import {
  LynxPixPixPspAdapter,
  lynxPixModeFromKey,
  verifyLynxWebhookSignature,
} from "./lynxpix.adapter";
import { MercadoPagoPixPspAdapter } from "./mercadopago.adapter";
import { getPixPspAdapter, PIX_PSP_OPTIONS } from "./index";
import { isPixPspProvider, pixPassWebhookUrl } from "./types";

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

function parseBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("pixPassWebhookUrl / isPixPspProvider", () => {
  const branchId = "123e4567-e89b-12d3-a456-426614174000";

  it("aponta para a rota real, com a filial, nos 4 PSPs", () => {
    vi.stubEnv("VITE_SITE_URL", "");
    vi.stubEnv("VERCEL_URL", "");
    expect(pixPassWebhookUrl("asaas", branchId)).toBe(
      `https://manostech-system.com.br/api/public/pix-pass-webhook/asaas/${branchId}`,
    );
    expect(pixPassWebhookUrl("mercadopago", branchId)).toBe(
      `https://manostech-system.com.br/api/public/pix-pass-webhook/mercadopago/${branchId}`,
    );
    expect(pixPassWebhookUrl("efi", branchId)).toBe(
      `https://manostech-system.com.br/api/public/pix-pass-webhook/efi/${branchId}`,
    );
    expect(pixPassWebhookUrl("lynxpix", branchId)).toBe(
      `https://manostech-system.com.br/api/public/pix-pass-webhook/lynxpix/${branchId}`,
    );
  });

  it("nunca gera a URL antiga sem rota (/api/public/pix-webhook/)", () => {
    vi.stubEnv("VITE_SITE_URL", "");
    vi.stubEnv("VERCEL_URL", "");
    for (const provider of ["asaas", "mercadopago", "efi", "lynxpix"] as const) {
      expect(pixPassWebhookUrl(provider, branchId)).not.toContain("/api/public/pix-webhook/");
      expect(pixPassWebhookUrl(provider, branchId)).toContain(
        `/api/public/pix-pass-webhook/${provider}/${branchId}`,
      );
    }
  });

  it("usa o domínio de produção quando não há URL configurada", () => {
    vi.stubEnv("VITE_SITE_URL", "");
    vi.stubEnv("VERCEL_URL", "");
    expect(pixPassWebhookUrl("asaas", branchId)).toBe(
      `https://manostech-system.com.br/api/public/pix-pass-webhook/asaas/${branchId}`,
    );
  });

  it("usa VITE_SITE_URL quando configurada", () => {
    vi.stubEnv("VITE_SITE_URL", "https://exemplo.com.br/");
    expect(pixPassWebhookUrl("mercadopago", branchId)).toBe(
      `https://exemplo.com.br/api/public/pix-pass-webhook/mercadopago/${branchId}`,
    );
  });

  it("usa VERCEL_URL quando não há VITE_SITE_URL", () => {
    vi.stubEnv("VITE_SITE_URL", "");
    vi.stubEnv("VERCEL_URL", "system-manos-abc123.vercel.app");
    expect(pixPassWebhookUrl("efi", branchId)).toBe(
      `https://system-manos-abc123.vercel.app/api/public/pix-pass-webhook/efi/${branchId}`,
    );
  });

  it("reconhece os três provedores", () => {
    expect(isPixPspProvider("asaas")).toBe(true);
    expect(isPixPspProvider("mercadopago")).toBe(true);
    expect(isPixPspProvider("efi")).toBe(true);
    expect(isPixPspProvider("pagbank")).toBe(false);
    expect(isPixPspProvider(null)).toBe(false);
  });
});

describe("Asaas validateCredentials", () => {
  it("aceita token válido chamando a base de produção", async () => {
    const { calls } = mockFetch((url) => {
      expect(url).toBe("https://api.asaas.com/v3/payments?limit=1");
      return { ok: true, status: 200, body: { data: [] } };
    });
    const adapter = new AsaasPixPspAdapter();
    await expect(adapter.validateCredentials({ accessToken: "token-valido" })).resolves.toEqual({
      ok: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.startsWith("https://api.asaas.com/v3")).toBe(true);
    expect(calls.some((call) => call.url.includes("sandbox"))).toBe(false);
  });

  it("401 vira erro leigo pedindo a chave de produção", async () => {
    const { calls } = mockFetch(() => ({
      ok: false,
      status: 401,
      body: { errors: [{ description: "invalid access token" }] },
    }));
    const adapter = new AsaasPixPspAdapter();
    const result = await adapter.validateCredentials({
      accessToken: "token-invalido",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("chave de produção");
      expect(result.error).not.toContain("401");
      expect(result.error).not.toContain("invalid access token");
    }
    expect(calls.some((call) => call.url.includes("sandbox"))).toBe(false);
  });

  it("Fase 3, item 18 (M8): o 401 cru fica no log do servidor, não no cliente", async () => {
    mockFetch(() => ({
      ok: false,
      status: 401,
      body: { errors: [{ description: "invalid access token" }] },
    }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const adapter = new AsaasPixPspAdapter();
    const result = await adapter.validateCredentials({
      accessToken: "token-invalido",
    });
    expect(result.ok).toBe(false);
    // O log registra status + corpo cru para o suporte distinguir
    // 401 (chave revogada) de 429/500 — o cliente só vê o leigo.
    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.flat().map(String).join(" ");
    expect(logged).toContain("401");
    expect(logged).toContain("invalid access token");
    errorSpy.mockRestore();
  });

  it("rejeita chave de testes: a produção responde 401 e o sandbox nunca é chamado", async () => {
    const { calls } = mockFetch((url) => {
      // Uma chave de testes só vale no sandbox; na produção ela é rejeitada.
      expect(url.startsWith("https://api.asaas.com/v3")).toBe(true);
      return { ok: false, status: 401, body: {} };
    });
    const adapter = new AsaasPixPspAdapter();
    const result = await adapter.validateCredentials({
      accessToken: "chave-de-testes",
    });
    expect(result).toEqual({
      ok: false,
      error: "Não consegui validar a chave. Confira se é a chave de produção e tente de novo.",
    });
    expect(calls).toHaveLength(1);
    expect(calls.every((call) => !call.url.includes("sandbox"))).toBe(true);
  });

  it("falha de rede vira erro leigo de tentar de novo", async () => {
    mockFetch(() => ({ ok: false, status: 503, body: {} }));
    const adapter = new AsaasPixPspAdapter();
    const result = await adapter.validateCredentials({
      accessToken: "token-valido",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("tente de novo em instantes");
    }
  });
});

describe("Asaas getPaymentStatus", () => {
  it("mapeia RECEIVED/CONFIRMED→paid, OVERDUE/DELETED→expired", async () => {
    mockFetch((url) => {
      const statusById: Record<string, string> = {
        pay_received: "RECEIVED",
        pay_confirmed: "CONFIRMED",
        pay_overdue: "OVERDUE",
        pay_deleted: "DELETED",
        pay_pending: "PENDING",
      };
      const id = url.split("/").pop() ?? "";
      return {
        ok: true,
        status: 200,
        body: { id, status: statusById[id] ?? "PENDING" },
      };
    });
    const adapter = new AsaasPixPspAdapter();
    const token = "token-valido";
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "pay_received" }),
    ).resolves.toBe("paid");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "pay_confirmed" }),
    ).resolves.toBe("paid");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "pay_overdue" }),
    ).resolves.toBe("expired");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "pay_deleted" }),
    ).resolves.toBe("expired");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "pay_pending" }),
    ).resolves.toBe("pending");
  });
});

describe("Asaas createPixCharge", () => {
  it("monta externalReference=txid e devolve payload e QR", async () => {
    mockFetch((url, init) => {
      if (url.includes("/customers?cpfCnpj=")) {
        expect(url).toContain("12345678000195");
        return { ok: true, status: 200, body: { data: [{ id: "cus_123" }] } };
      }
      if (url.endsWith("/payments") && init?.method === "POST") {
        const body = parseBody(init);
        expect(body["externalReference"]).toBe("TXID-TESTE-123");
        expect(body["billingType"]).toBe("PIX");
        expect(body["value"]).toBeCloseTo(19.9);
        expect(body["customer"]).toBe("cus_123");
        return { ok: true, status: 200, body: { id: "pay_123", status: "PENDING" } };
      }
      if (url.includes("/pixQrCode")) {
        return {
          ok: true,
          status: 200,
          body: {
            payload: "000201PIX-TESTE",
            encodedImage: "iVBORw0KGgo=",
            expirationDate: "2026-12-05T12:10:00.000Z",
          },
        };
      }
      throw new Error(`URL não mockada: ${url}`);
    });
    const adapter = new AsaasPixPspAdapter();
    const expiresAt = new Date("2026-12-05T12:10:00.000Z");
    const charge = await adapter.createPixCharge({
      amountCents: 1990,
      txid: "TXID-TESTE-123",
      expiresAt,
      description: "Wi-Fi 1 hora",
      accessToken: "token-valido",
      companyDocument: "12.345.678/0001-95",
      companyName: "Empresa Teste",
    });
    expect(charge).toEqual({
      pspPaymentId: "pay_123",
      txid: "TXID-TESTE-123",
      payload: "000201PIX-TESTE",
      qrCodeImage: "iVBORw0KGgo=",
      expiresAt,
    });
  });

  it("cria o cliente da empresa quando não existe", async () => {
    const seen: string[] = [];
    mockFetch((url, init) => {
      seen.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/customers?cpfCnpj=")) {
        return { ok: true, status: 200, body: { data: [] } };
      }
      if (url.endsWith("/customers") && init?.method === "POST") {
        const body = parseBody(init);
        expect(body["cpfCnpj"]).toBe("12345678000195");
        expect(body["name"]).toBe("Empresa Teste");
        return { ok: true, status: 201, body: { id: "cus_novo" } };
      }
      if (url.endsWith("/payments") && init?.method === "POST") {
        return { ok: true, status: 200, body: { id: "pay_456", status: "PENDING" } };
      }
      if (url.includes("/pixQrCode")) {
        return {
          ok: true,
          status: 200,
          body: { payload: "000201PIX", encodedImage: "img", expirationDate: "" },
        };
      }
      throw new Error(`URL não mockada: ${url}`);
    });
    const adapter = new AsaasPixPspAdapter();
    const charge = await adapter.createPixCharge({
      amountCents: 1000,
      txid: "TXID-2",
      expiresAt: new Date("2026-12-05T12:10:00.000Z"),
      accessToken: "token-valido",
      companyDocument: "12345678000195",
      companyName: "Empresa Teste",
    });
    expect(charge.pspPaymentId).toBe("pay_456");
    expect(seen.some((entry) => entry.startsWith("POST https://api.asaas.com/v3/customers"))).toBe(
      true,
    );
  });

  it("sem documento da empresa, falha com erro leigo antes de chamar a API", async () => {
    const { calls } = mockFetch(() => {
      throw new Error("não deveria chamar a API sem documento");
    });
    const adapter = new AsaasPixPspAdapter();
    await expect(
      adapter.createPixCharge({
        amountCents: 1000,
        txid: "TXID-3",
        expiresAt: new Date("2026-12-05T12:10:00.000Z"),
        accessToken: "token-valido",
      }),
    ).rejects.toThrow("documento da empresa");
    expect(calls).toHaveLength(0);
  });
});

describe("Asaas normalizeWebhookEvent", () => {
  it("sem payment.id retorna null", () => {
    const adapter = new AsaasPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        { event: "PAYMENT_RECEIVED", payment: { status: "RECEIVED" } },
        new Headers(),
      ),
    ).toBeNull();
    expect(adapter.normalizeWebhookEvent({ event: "PAYMENT_RECEIVED" }, new Headers())).toBeNull();
    expect(adapter.normalizeWebhookEvent(null, new Headers())).toBeNull();
  });

  it("normaliza PAYMENT_RECEIVED com txid e valor", () => {
    const adapter = new AsaasPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        {
          event: "PAYMENT_RECEIVED",
          payment: {
            id: "pay_1",
            status: "RECEIVED",
            externalReference: "TXID-123",
            value: 19.9,
          },
        },
        new Headers(),
      ),
    ).toEqual({
      pspPaymentId: "pay_1",
      txid: "TXID-123",
      amountCents: 1990,
      status: "paid",
      rawEventType: "PAYMENT_RECEIVED",
    });
  });
});

describe("Mercado Pago validateCredentials", () => {
  it("401 vira erro leigo pedindo a chave de produção", async () => {
    mockFetch((url) => {
      expect(url).toBe("https://api.mercadopago.com/v1/payments/search?limit=1");
      return { ok: false, status: 401, body: { message: "unauthorized" } };
    });
    const adapter = new MercadoPagoPixPspAdapter();
    const result = await adapter.validateCredentials({
      accessToken: "token-invalido",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("chave de produção");
    }
  });
});

describe("Mercado Pago createPixCharge", () => {
  it("extrai qr_code e qr_code_base64 e usa external_reference=txid", async () => {
    mockFetch((url, init) => {
      expect(url).toBe("https://api.mercadopago.com/v1/payments");
      expect(init?.method).toBe("POST");
      const body = parseBody(init);
      expect(body["transaction_amount"]).toBeCloseTo(19.9);
      expect(body["payment_method_id"]).toBe("pix");
      expect(body["external_reference"]).toBe("TXID-MP-123");
      return {
        ok: true,
        status: 201,
        body: {
          id: 987654321,
          status: "pending",
          point_of_interaction: {
            transaction_data: {
              qr_code: "000201MP-TESTE",
              qr_code_base64: "iVBORw0KGgo=",
            },
          },
        },
      };
    });
    const adapter = new MercadoPagoPixPspAdapter();
    const expiresAt = new Date("2026-12-05T12:10:00.000Z");
    const charge = await adapter.createPixCharge({
      amountCents: 1990,
      txid: "TXID-MP-123",
      expiresAt,
      description: "Wi-Fi 1 hora",
      accessToken: "token-valido",
    });
    expect(charge).toEqual({
      pspPaymentId: "987654321",
      txid: "TXID-MP-123",
      payload: "000201MP-TESTE",
      qrCodeImage: "data:image/png;base64,iVBORw0KGgo=",
      expiresAt,
    });
  });
});

describe("Mercado Pago getPaymentStatus", () => {
  it("mapeia approved→paid, refunded→refunded, cancelled→expired", async () => {
    mockFetch((url) => {
      const statusById: Record<string, string> = {
        "111": "approved",
        "222": "refunded",
        "333": "cancelled",
        "444": "in_process",
      };
      const id = url.split("/").pop() ?? "";
      return { ok: true, status: 200, body: { id, status: statusById[id] } };
    });
    const adapter = new MercadoPagoPixPspAdapter();
    const token = "token-valido";
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "111" }),
    ).resolves.toBe("paid");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "222" }),
    ).resolves.toBe("refunded");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "333" }),
    ).resolves.toBe("expired");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "444" }),
    ).resolves.toBe("pending");
  });
});

describe("Mercado Pago ensureWebhook", () => {
  it("sem appId devolve a URL manual pronta para colar — a mesma que recebeu", async () => {
    const { calls } = mockFetch(() => {
      throw new Error("não deveria chamar a API sem appId");
    });
    const adapter = new MercadoPagoPixPspAdapter();
    const webhookUrl =
      "https://manostech-system.com.br/api/public/pix-pass-webhook/mercadopago/123e4567-e89b-12d3-a456-426614174000";
    await expect(
      adapter.ensureWebhook({
        accessToken: "token-valido",
        webhookUrl,
        webhookToken: "segredo",
      }),
    ).resolves.toEqual({
      webhookId: null,
      manualUrl: webhookUrl,
    });
    expect(calls).toHaveLength(0);
  });
});

describe("Mercado Pago normalizeWebhookEvent", () => {
  const secret = "segredo-teste";
  const dataId = "987654321";
  const requestId = "req-123";
  const ts = "1704900000";
  const canonical = `id:${dataId};request-id:${requestId};ts:${ts};`;
  const validV1 = createHmac("sha256", secret).update(canonical).digest("hex");
  const body = {
    type: "payment",
    action: "payment.updated",
    data: { id: dataId },
  };

  it("com x-signature inválida retorna null", () => {
    const adapter = new MercadoPagoPixPspAdapter();
    const headers = new Headers({
      "x-signature": `ts=${ts},v1=assinatura-invalida`,
      "x-request-id": requestId,
    });
    expect(adapter.normalizeWebhookEvent(body, headers, secret)).toBeNull();
  });

  it("sem x-signature e com segredo configurado retorna null", () => {
    const adapter = new MercadoPagoPixPspAdapter();
    expect(adapter.normalizeWebhookEvent(body, new Headers(), secret)).toBeNull();
  });

  it("com x-signature válida retorna o evento como gatilho (status pendente até a API confirmar)", () => {
    const adapter = new MercadoPagoPixPspAdapter();
    const headers = new Headers({
      "x-signature": `ts=${ts},v1=${validV1}`,
      "x-request-id": requestId,
    });
    expect(adapter.normalizeWebhookEvent(body, headers, secret)).toEqual({
      pspPaymentId: dataId,
      txid: null,
      amountCents: null,
      status: "pending",
      rawEventType: "payment.updated",
    });
  });

  it("sem segredo configurado aceita o evento como gatilho não-confiável", () => {
    const adapter = new MercadoPagoPixPspAdapter();
    expect(adapter.normalizeWebhookEvent(body, new Headers())).toEqual({
      pspPaymentId: dataId,
      txid: null,
      amountCents: null,
      status: "pending",
      rawEventType: "payment.updated",
    });
  });

  it("sem data.id retorna null", () => {
    const adapter = new MercadoPagoPixPspAdapter();
    expect(adapter.normalizeWebhookEvent({ type: "payment", data: {} }, new Headers())).toBeNull();
  });
});

describe("getPixPspAdapter / PIX_PSP_OPTIONS", () => {
  it("devolve o adapter certo por provedor", () => {
    expect(getPixPspAdapter("asaas").provider).toBe("asaas");
    expect(getPixPspAdapter("mercadopago").provider).toBe("mercadopago");
    expect(getPixPspAdapter("lynxpix").provider).toBe("lynxpix");
  });

  it("efi lança erro: chega na Entrega 2", () => {
    expect(() => getPixPspAdapter("efi")).toThrow("EFI Bank chega na Entrega 2 do Caixa Extra v1.");
  });

  it("EFI aparece como indisponível nas opções do painel; LynxPix disponível", () => {
    expect(PIX_PSP_OPTIONS).toEqual([
      { provider: "asaas", label: "Asaas (recomendado)", available: true },
      { provider: "mercadopago", label: "Mercado Pago", available: true },
      { provider: "lynxpix", label: "LynxPix (sem CNPJ)", available: true },
      { provider: "efi", label: "EFI Bank (em breve)", available: false },
    ]);
  });
});

describe("Asaas verifyPayment (trava 2)", () => {
  it("devolve status + valor exato + txid da API oficial", async () => {
    mockFetch((url) => {
      expect(url).toBe("https://api.asaas.com/v3/payments/pay_123");
      return {
        ok: true,
        status: 200,
        body: {
          id: "pay_123",
          status: "RECEIVED",
          value: 19.9,
          externalReference: "TXID-TESTE-123",
          paymentDate: "2026-12-06T10:30:00.000-03:00",
        },
      };
    });
    const adapter = new AsaasPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "token-valido", pspPaymentId: "pay_123" }),
    ).resolves.toEqual({
      status: "paid",
      amountCents: 1990,
      txid: "TXID-TESTE-123",
      paidAt: "2026-12-06T10:30:00.000-03:00",
    });
  });

  it("sem paymentDate, paidAt é null e a baixa usa a hora da baixa", async () => {
    mockFetch(() => ({
      ok: true,
      status: 200,
      body: {
        id: "pay_124",
        status: "RECEIVED",
        value: 19.9,
        externalReference: "TXID-TESTE-124",
      },
    }));
    const adapter = new AsaasPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "token-valido", pspPaymentId: "pay_124" }),
    ).resolves.toEqual({
      status: "paid",
      amountCents: 1990,
      txid: "TXID-TESTE-124",
      paidAt: null,
    });
  });

  it("falha da API vira erro leigo, sem detalhe técnico", async () => {
    mockFetch(() => ({ ok: false, status: 503, body: {} }));
    const adapter = new AsaasPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "token-valido", pspPaymentId: "pay_123" }),
    ).rejects.toThrow("Não consegui consultar o pagamento agora");
  });
});

describe("Mercado Pago verifyPayment (trava 2)", () => {
  it("devolve status + valor exato + external_reference da API oficial", async () => {
    mockFetch((url) => {
      expect(url).toBe("https://api.mercadopago.com/v1/payments/987654321");
      return {
        ok: true,
        status: 200,
        body: {
          id: 987654321,
          status: "approved",
          transaction_amount: 10,
          external_reference: "TXID-MP-123",
          date_approved: "2026-12-06T10:31:00.000-03:00",
        },
      };
    });
    const adapter = new MercadoPagoPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "token-valido", pspPaymentId: "987654321" }),
    ).resolves.toEqual({
      status: "paid",
      amountCents: 1000,
      txid: "TXID-MP-123",
      paidAt: "2026-12-06T10:31:00.000-03:00",
    });
  });

  it("sem date_approved, paidAt é null e a baixa usa a hora da baixa", async () => {
    mockFetch(() => ({
      ok: true,
      status: 200,
      body: {
        id: 223,
        status: "approved",
        transaction_amount: 10,
        external_reference: "TXID-MP-223",
      },
    }));
    const adapter = new MercadoPagoPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "token-valido", pspPaymentId: "223" }),
    ).resolves.toEqual({
      status: "paid",
      amountCents: 1000,
      txid: "TXID-MP-223",
      paidAt: null,
    });
  });

  it("refunded do Mercado Pago mapeia para refunded com valor e txid", async () => {
    mockFetch(() => ({
      ok: true,
      status: 200,
      body: {
        id: 222,
        status: "refunded",
        transaction_amount: 10,
        external_reference: "TXID-MP-222",
        date_approved: "2026-12-06T09:00:00.000-03:00",
      },
    }));
    const adapter = new MercadoPagoPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "token-valido", pspPaymentId: "222" }),
    ).resolves.toEqual({
      status: "refunded",
      amountCents: 1000,
      txid: "TXID-MP-222",
      paidAt: "2026-12-06T09:00:00.000-03:00",
    });
  });
});

describe("LynxPix no pixPassWebhookUrl", () => {
  const branchId = "123e4567-e89b-12d3-a456-426614174000";

  it("inclui a LynxPix no domínio de produção", () => {
    vi.stubEnv("VITE_SITE_URL", "");
    vi.stubEnv("VERCEL_URL", "");
    expect(pixPassWebhookUrl("lynxpix", branchId)).toBe(
      `https://manostech-system.com.br/api/public/pix-pass-webhook/lynxpix/${branchId}`,
    );
  });

  it("reconhece a LynxPix como quarto provedor", () => {
    expect(isPixPspProvider("lynxpix")).toBe(true);
  });
});

describe("LynxPix validateCredentials", () => {
  it("aceita chave de testes: sonda GET /v1/store devolve mode test", async () => {
    const { calls } = mockFetch((url) => {
      expect(url).toBe("https://lynxpix.cc/api/v1/store");
      return {
        ok: true,
        status: 200,
        body: { data: { mode: "test" }, error: null },
      };
    });
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.validateCredentials({ accessToken: "lynx_test_abc", pixKey: "13937551948" }),
    ).resolves.toEqual({ ok: true, mode: "test" });
    expect(calls).toHaveLength(1);
  });

  it("aceita chave de produção: mode live", async () => {
    mockFetch(() => ({
      ok: true,
      status: 200,
      body: { data: { mode: "live" }, error: null },
    }));
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.validateCredentials({ accessToken: "lynx_live_abc" }),
    ).resolves.toEqual({ ok: true, mode: "live" });
  });

  it("usa o header Authorization: Bearer (não X-API-Key)", async () => {
    const { calls } = mockFetch(() => ({
      ok: true,
      status: 200,
      body: { data: { mode: "test" }, error: null },
    }));
    const adapter = new LynxPixPixPspAdapter();
    await adapter.validateCredentials({ accessToken: "lynx_test_abc" });
    expect(calls).toHaveLength(1);
    const headers = calls[0]?.init?.headers as Headers | undefined;
    expect(headers?.get("Authorization")).toBe("Bearer lynx_test_abc");
    expect(headers?.get("X-API-Key")).toBeNull();
  });

  it("401 vira erro leigo sem detalhe técnico", async () => {
    mockFetch(() => ({
      ok: false,
      status: 401,
      body: { data: null, error: { message: "unauthorized" } },
    }));
    const adapter = new LynxPixPixPspAdapter();
    const result = await adapter.validateCredentials({ accessToken: "chave-invalida" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("API key");
      expect(result.error).not.toContain("401");
      expect(result.error).not.toContain("unauthorized");
    }
  });

  it("403 (sem o escopo STORE:READ) vira erro leigo", async () => {
    mockFetch(() => ({
      ok: false,
      status: 403,
      body: { data: null, error: "forbidden" },
    }));
    const adapter = new LynxPixPixPspAdapter();
    const result = await adapter.validateCredentials({ accessToken: "lynx_test_sem_escopo" });
    expect(result.ok).toBe(false);
  });

  it("falha de rede vira erro leigo de tentar de novo", async () => {
    mockFetch(() => ({ ok: false, status: 503, body: {} }));
    const adapter = new LynxPixPixPspAdapter();
    const result = await adapter.validateCredentials({ accessToken: "lynx_test_abc" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("tente de novo em instantes");
    }
  });

  it("não chama nenhum endpoint de chaves Pix: a chave Pix não é conferida pela API", async () => {
    const { calls } = mockFetch((url) => {
      expect(url).not.toContain("/pix-keys");
      expect(url).not.toContain("/charges");
      return {
        ok: true,
        status: 200,
        body: { data: { mode: "test" }, error: null },
      };
    });
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.validateCredentials({ accessToken: "lynx_test_abc", pixKey: "13937551948" }),
    ).resolves.toEqual({ ok: true, mode: "test" });
    expect(calls).toHaveLength(1);
  });
});

describe("lynxPixModeFromKey", () => {
  it("deriva test/live do prefixo da chave", () => {
    expect(lynxPixModeFromKey("lynx_test_abc")).toBe("test");
    expect(lynxPixModeFromKey("lynx_live_abc")).toBe("live");
    expect(lynxPixModeFromKey("outra-chave")).toBeNull();
    expect(lynxPixModeFromKey(null)).toBeNull();
    expect(lynxPixModeFromKey(undefined)).toBeNull();
  });
});

describe("LynxPix createPixCharge", () => {
  it("cria em POST /v1/pixQrCode/create com amountCents + txid em metadata e devolve brCode", async () => {
    mockFetch((url, init) => {
      expect(url).toBe("https://lynxpix.cc/api/v1/pixQrCode/create");
      expect(init?.method).toBe("POST");
      const body = parseBody(init);
      expect(body["amountCents"]).toBe(1990);
      expect(body["description"]).toBe("Wi-Fi 1 hora");
      expect(typeof body["expiresIn"]).toBe("number");
      expect(body["expiresIn"]).toBeGreaterThanOrEqual(60);
      expect(body["expiresIn"]).toBeLessThanOrEqual(600);
      expect(body["metadata"]).toEqual({ txid: "MT0123456789ABCDEF01234567" });
      expect(body["txid"]).toBeUndefined();
      return {
        ok: true,
        status: 201,
        body: {
          data: {
            id: "chg_123",
            kind: "pixQrCode",
            status: "PENDING",
            amount: 1990,
            netAmount: 1960,
            brCode: "000201LYNX-TESTE",
            brCodeBase64: "data:image/png;base64,iVBORw0KGgo=",
            devMode: true,
            expiresAt: "2026-12-05T12:10:00.000Z",
            createdAt: "2026-12-05T12:00:00.000Z",
          },
          error: null,
        },
      };
    });
    const adapter = new LynxPixPixPspAdapter();
    const expiresAt = new Date(Date.now() + 600_000);
    const charge = await adapter.createPixCharge({
      amountCents: 1990,
      txid: "MT0123456789ABCDEF01234567",
      expiresAt,
      description: "Wi-Fi 1 hora",
      accessToken: "lynx_test_abc",
    });
    expect(charge).toEqual({
      pspPaymentId: "chg_123",
      txid: "MT0123456789ABCDEF01234567",
      payload: "000201LYNX-TESTE",
      qrCodeImage: "data:image/png;base64,iVBORw0KGgo=",
      expiresAt,
    });
  });

  it("valor abaixo de R$ 2,00 é recusado com mensagem leiga, sem chamar a API", async () => {
    const { calls } = mockFetch(() => ({
      ok: true,
      status: 201,
      body: { data: {}, error: null },
    }));
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.createPixCharge({
        amountCents: 100,
        txid: "MT0123456789ABCDEF01234567",
        expiresAt: new Date(Date.now() + 600_000),
        accessToken: "lynx_test_abc",
      }),
    ).rejects.toThrow("valor mínimo");
    expect(calls).toHaveLength(0);
  });

  it("401 ao criar vira erro leigo de chave inválida", async () => {
    mockFetch(() => ({
      ok: false,
      status: 401,
      body: { data: null, error: { message: "unauthorized" } },
    }));
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.createPixCharge({
        amountCents: 1000,
        txid: "MT0123456789ABCDEF01234567",
        expiresAt: new Date(Date.now() + 600_000),
        accessToken: "chave-invalida",
      }),
    ).rejects.toThrow("chave do estabelecimento parece inválida");
  });
});

describe("LynxPix getPaymentStatus / verifyPayment (trava 2)", () => {
  it("mapeia os status em MAIÚSCULAS: PAID→paid, REFUNDED→refunded, EXPIRED/FAILED/CANCELED→expired", async () => {
    mockFetch((url) => {
      const id = new URL(url).searchParams.get("id") ?? "";
      const statusById: Record<string, string> = {
        chg_paid: "PAID",
        chg_refunded: "REFUNDED",
        chg_expired: "EXPIRED",
        chg_failed: "FAILED",
        chg_canceled: "CANCELED",
        chg_pending: "PENDING",
      };
      return {
        ok: true,
        status: 200,
        body: {
          data: { id, status: statusById[id] ?? "PENDING", amount: 1990 },
          error: null,
        },
      };
    });
    const adapter = new LynxPixPixPspAdapter();
    const token = "lynx_test_abc";
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "chg_paid" }),
    ).resolves.toBe("paid");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "chg_refunded" }),
    ).resolves.toBe("refunded");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "chg_expired" }),
    ).resolves.toBe("expired");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "chg_failed" }),
    ).resolves.toBe("expired");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "chg_canceled" }),
    ).resolves.toBe("expired");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "chg_pending" }),
    ).resolves.toBe("pending");
  });

  it("consulta em GET /v1/pixQrCode/check?id= e devolve status + valor, sem chave Pix destino", async () => {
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
            endToEndId: "E123",
          },
          error: null,
        },
      };
    });
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "lynx_test_abc", pspPaymentId: "chg_123" }),
    ).resolves.toEqual({
      status: "paid",
      amountCents: 1990,
      txid: null,
      pixKey: null,
      paidAt: "2026-12-05T12:01:00.000Z",
    });
  });

  it("falha da API vira erro leigo, sem detalhe técnico", async () => {
    mockFetch(() => ({ ok: false, status: 503, body: {} }));
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "lynx_test_abc", pspPaymentId: "chg_123" }),
    ).rejects.toThrow("Não consegui consultar o pagamento agora");
  });
});

describe("LynxPix ensureWebhook (webhook não é necessário)", () => {
  it("é no-op: não chama a API e devolve webhookId null", async () => {
    const { calls } = mockFetch(() => ({
      ok: true,
      status: 200,
      body: { data: [], error: null },
    }));
    const adapter = new LynxPixPixPspAdapter();
    // O no-op não recebe nada: nem com os argumentos do contrato ele
    // pode chamar a API (não há cadastro de webhook via API).
    await expect(adapter.ensureWebhook()).resolves.toEqual({ webhookId: null });
    expect(calls).toHaveLength(0);
  });
});

describe("LynxPix normalizeWebhookEvent", () => {
  it("normaliza charge.paid com txid em metadata e valor", () => {
    const adapter = new LynxPixPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        {
          id: "evt_1",
          type: "charge.paid",
          data: {
            id: "chg_123",
            metadata: { txid: "MT0123456789ABCDEF01234567" },
            amount: 1990,
            status: "PAID",
          },
        },
        new Headers(),
      ),
    ).toEqual({
      pspPaymentId: "chg_123",
      txid: "MT0123456789ABCDEF01234567",
      amountCents: 1990,
      status: "paid",
      rawEventType: "charge.paid",
    });
  });

  it("FAILED e CANCELED viram expired; REFUNDED vira refunded", () => {
    const adapter = new LynxPixPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        { id: "evt_2", type: "charge.failed", data: { id: "chg_9", status: "FAILED" } },
        new Headers(),
      ),
    ).toMatchObject({ pspPaymentId: "chg_9", status: "expired", rawEventType: "charge.failed" });
    expect(
      adapter.normalizeWebhookEvent(
        { id: "evt_3", type: "charge.refunded", data: { id: "chg_8", status: "REFUNDED" } },
        new Headers(),
      ),
    ).toMatchObject({ pspPaymentId: "chg_8", status: "refunded" });
  });

  it("sem id da cobrança retorna null", () => {
    const adapter = new LynxPixPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        { id: "evt_4", type: "charge.paid", data: { status: "PAID" } },
        new Headers(),
      ),
    ).toBeNull();
    expect(adapter.normalizeWebhookEvent(null, new Headers())).toBeNull();
  });
});

describe("verifyLynxWebhookSignature (t=<ts>,v1=<hmac> sobre ${ts}.${corpo})", () => {
  const secret = "whsec_teste";
  const rawBody = '{"id":"evt_1","type":"charge.paid","data":{"id":"chg_123"}}';
  const nowMs = 1_766_000_000_000;
  const timestamp = Math.floor(nowMs / 1000);
  const valid = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
  const header = `t=${timestamp},v1=${valid}`;

  it("aceita a assinatura correta no formato documentado", () => {
    expect(
      verifyLynxWebhookSignature({ rawBodyText: rawBody, signatureHeader: header, secret, nowMs }),
    ).toBe(true);
  });

  it("rejeita assinatura errada, corpo alterado, header ausente e formato antigo", () => {
    const oldFormat = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
    expect(
      verifyLynxWebhookSignature({
        rawBodyText: rawBody,
        signatureHeader: `t=${timestamp},v1=${"0".repeat(64)}`,
        secret,
        nowMs,
      }),
    ).toBe(false);
    expect(
      verifyLynxWebhookSignature({
        rawBodyText: `${rawBody} `,
        signatureHeader: header,
        secret,
        nowMs,
      }),
    ).toBe(false);
    expect(
      verifyLynxWebhookSignature({
        rawBodyText: rawBody,
        signatureHeader: null,
        secret,
        nowMs,
      }),
    ).toBe(false);
    // Formato antigo (só o hex, sem t= e v1=) não é mais aceito.
    expect(
      verifyLynxWebhookSignature({
        rawBodyText: rawBody,
        signatureHeader: oldFormat,
        secret,
        nowMs,
      }),
    ).toBe(false);
  });

  it("rejeita timestamp fora da tolerância de 5 minutos", () => {
    const staleTimestamp = timestamp - 6 * 60;
    const stale = createHmac("sha256", secret)
      .update(`${staleTimestamp}.${rawBody}`, "utf8")
      .digest("hex");
    expect(
      verifyLynxWebhookSignature({
        rawBodyText: rawBody,
        signatureHeader: `t=${staleTimestamp},v1=${stale}`,
        secret,
        nowMs,
      }),
    ).toBe(false);
  });
});
