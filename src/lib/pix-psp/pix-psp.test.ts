import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsaasPixPspAdapter } from "./asaas.adapter";
import {
  LynxPixPixPspAdapter,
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
    expect(pixPassWebhookUrl("lynxpix", branchId)).toBe(
      `https://manostech-system.com.br/api/public/pix-pass-webhook/lynxpix/${branchId}`,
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

  it("reconhece os quatro provedores", () => {
    expect(isPixPspProvider("asaas")).toBe(true);
    expect(isPixPspProvider("mercadopago")).toBe(true);
    expect(isPixPspProvider("efi")).toBe(true);
    expect(isPixPspProvider("lynxpix")).toBe(true);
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
  it("mapeia RECEIVED/CONFIRMED→paid, OVERDUE→expired, DELETED→refunded", async () => {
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
    ).resolves.toBe("refunded");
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
      },
    }));
    const adapter = new MercadoPagoPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "token-valido", pspPaymentId: "222" }),
    ).resolves.toEqual({
      status: "refunded",
      amountCents: 1000,
      txid: "TXID-MP-222",
    });
  });
});

describe("LynxPix validateCredentials", () => {
  const pixKey = "cliente@exemplo.com.br";

  it("aceita chave válida + chave Pix ativa vinculada", async () => {
    const { calls } = mockFetch((url) => {
      expect(url.startsWith("https://lynxpix.cc/api/v1")).toBe(true);
      if (url.includes("/pix-keys")) {
        return {
          ok: true,
          status: 200,
          body: {
            data: [
              { key: "outra@exemplo.com.br", status: "active" },
              { key: pixKey, status: "active" },
            ],
          },
        };
      }
      expect(url).toBe("https://lynxpix.cc/api/v1/charges?limit=1");
      return { ok: true, status: 200, body: { data: [] } };
    });
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.validateCredentials({ accessToken: "lynx-valida", pixKey }),
    ).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("401 vira erro leigo pedindo a chave de produção", async () => {
    mockFetch(() => ({
      ok: false,
      status: 401,
      body: { data: null, error: { message: "unauthorized" } },
    }));
    const adapter = new LynxPixPixPspAdapter();
    const result = await adapter.validateCredentials({
      accessToken: "chave-invalida",
      pixKey,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("chave de produção");
      expect(result.error).not.toContain("401");
      expect(result.error).not.toContain("unauthorized");
    }
  });

  it("chave Pix ausente na conta vira erro leigo de chave Pix", async () => {
    mockFetch((url) => {
      if (url.includes("/pix-keys")) {
        return {
          ok: true,
          status: 200,
          body: { data: [{ key: "outra@exemplo.com.br", status: "active" }] },
        };
      }
      return { ok: true, status: 200, body: { data: [] } };
    });
    const adapter = new LynxPixPixPspAdapter();
    const result = await adapter.validateCredentials({
      accessToken: "lynx-valida",
      pixKey,
    });
    expect(result).toEqual({
      ok: false,
      error:
        "Não encontrei essa chave Pix ativa na conta LynxPix. Confira a chave no painel da LynxPix e tente de novo.",
    });
  });

  it("chave Pix inativa na conta não valida", async () => {
    mockFetch((url) => {
      if (url.includes("/pix-keys")) {
        return {
          ok: true,
          status: 200,
          body: { data: [{ key: pixKey, status: "inactive" }] },
        };
      }
      return { ok: true, status: 200, body: { data: [] } };
    });
    const adapter = new LynxPixPixPspAdapter();
    const result = await adapter.validateCredentials({
      accessToken: "lynx-valida",
      pixKey,
    });
    expect(result.ok).toBe(false);
  });

  it("sem chave Pix informada, falha antes de chamar a API de chaves", async () => {
    const { calls } = mockFetch((url) => {
      expect(url).toBe("https://lynxpix.cc/api/v1/charges?limit=1");
      return { ok: true, status: 200, body: { data: [] } };
    });
    const adapter = new LynxPixPixPspAdapter();
    const result = await adapter.validateCredentials({ accessToken: "lynx-valida" });
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("falha de rede vira erro leigo de tentar de novo", async () => {
    mockFetch(() => ({ ok: false, status: 503, body: {} }));
    const adapter = new LynxPixPixPspAdapter();
    const result = await adapter.validateCredentials({
      accessToken: "lynx-valida",
      pixKey,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("tente de novo em instantes");
    }
  });
});

describe("LynxPix createPixCharge", () => {
  it("desembrulha o envelope { data, error }, manda amount em centavos + txid e devolve payload e QR", async () => {
    mockFetch((url, init) => {
      expect(url).toBe("https://lynxpix.cc/api/v1/charges");
      expect(init?.method).toBe("POST");
      const body = parseBody(init);
      expect(body["amount"]).toBe(1990);
      expect(body["txid"]).toBe("MT0123456789ABCDEF01234567");
      expect(body["description"]).toBe("Wi-Fi 1 hora");
      expect(typeof body["expires_in"]).toBe("number");
      expect(body["expires_in"]).toBeGreaterThanOrEqual(60);
      expect(body["expires_in"]).toBeLessThanOrEqual(600);
      return {
        ok: true,
        status: 201,
        body: {
          data: {
            id: "ch_123",
            txid: "MT0123456789ABCDEF01234567",
            status: "pending",
            amount: 1990,
            pix_copy_paste: "000201LYNX-TESTE",
            qr_code_base64: "iVBORw0KGgo=",
            expires_at: "2026-12-05T12:10:00.000Z",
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
      accessToken: "lynx-valida",
    });
    expect(charge).toEqual({
      pspPaymentId: "ch_123",
      txid: "MT0123456789ABCDEF01234567",
      payload: "000201LYNX-TESTE",
      qrCodeImage: "data:image/png;base64,iVBORw0KGgo=",
      expiresAt,
    });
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
  it("mapeia paid→paid, refunded→refunded, expired/failed→expired", async () => {
    mockFetch((url) => {
      const statusById: Record<string, string> = {
        ch_paid: "paid",
        ch_refunded: "refunded",
        ch_expired: "expired",
        ch_failed: "failed",
        ch_pending: "pending",
      };
      const id = url.split("/").pop() ?? "";
      return {
        ok: true,
        status: 200,
        body: { data: { id, status: statusById[id] ?? "pending", amount: 1990 } },
      };
    });
    const adapter = new LynxPixPixPspAdapter();
    const token = "lynx-valida";
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "ch_paid" }),
    ).resolves.toBe("paid");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "ch_refunded" }),
    ).resolves.toBe("refunded");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "ch_expired" }),
    ).resolves.toBe("expired");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "ch_failed" }),
    ).resolves.toBe("expired");
    await expect(
      adapter.getPaymentStatus({ accessToken: token, pspPaymentId: "ch_pending" }),
    ).resolves.toBe("pending");
  });

  it("devolve status + valor exato + txid + chave Pix destino da API oficial", async () => {
    mockFetch((url) => {
      expect(url).toBe("https://lynxpix.cc/api/v1/charges/ch_123");
      return {
        ok: true,
        status: 200,
        body: {
          data: {
            id: "ch_123",
            status: "paid",
            amount: 1990,
            txid: "MT0123456789ABCDEF01234567",
            pix_key: "cliente@exemplo.com.br",
          },
          error: null,
        },
      };
    });
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "lynx-valida", pspPaymentId: "ch_123" }),
    ).resolves.toEqual({
      status: "paid",
      amountCents: 1990,
      txid: "MT0123456789ABCDEF01234567",
      pixKey: "cliente@exemplo.com.br",
    });
  });

  it("falha da API vira erro leigo, sem detalhe técnico", async () => {
    mockFetch(() => ({ ok: false, status: 503, body: {} }));
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.verifyPayment({ accessToken: "lynx-valida", pspPaymentId: "ch_123" }),
    ).rejects.toThrow("Não consegui consultar o pagamento agora");
  });
});

describe("LynxPix ensureWebhook", () => {
  it("cadastra o webhook com url, eventos e segredo e devolve o id", async () => {
    mockFetch((url, init) => {
      if (url.endsWith("/webhooks") && init?.method !== "POST") {
        return { ok: true, status: 200, body: { data: [] } };
      }
      expect(url).toBe("https://lynxpix.cc/api/v1/webhooks");
      expect(init?.method).toBe("POST");
      const body = parseBody(init);
      expect(body["url"]).toBe("https://manostech-system.com.br/api/public/pix-pass-webhook/lynxpix/123e4567-e89b-12d3-a456-426614174000");
      expect(body["events"]).toContain("charge.paid");
      expect(body["events"]).toContain("charge.refunded");
      expect(body["secret"]).toBe("segredo-webhook");
      return {
        ok: true,
        status: 201,
        body: { data: { id: "wh_123", url: body["url"] }, error: null },
      };
    });
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.ensureWebhook({
        accessToken: "lynx-valida",
        webhookUrl: "https://manostech-system.com.br/api/public/pix-pass-webhook/lynxpix/123e4567-e89b-12d3-a456-426614174000",
        webhookToken: "segredo-webhook",
      }),
    ).resolves.toEqual({ webhookId: "wh_123" });
  });

  it("se o cadastro falhar, devolve a URL manual pronta para colar (polling cobre a venda)", async () => {
    mockFetch(() => ({ ok: false, status: 403, body: { data: null, error: "forbidden" } }));
    const adapter = new LynxPixPixPspAdapter();
    await expect(
      adapter.ensureWebhook({
        accessToken: "lynx-valida",
        webhookUrl: "https://manostech-system.com.br/api/public/pix-pass-webhook/lynxpix/123e4567-e89b-12d3-a456-426614174000",
        webhookToken: "segredo-webhook",
      }),
    ).resolves.toEqual({
      webhookId: null,
      manualUrl: "https://manostech-system.com.br/api/public/pix-pass-webhook/lynxpix/123e4567-e89b-12d3-a456-426614174000",
    });
  });
});

describe("LynxPix normalizeWebhookEvent", () => {
  it("normaliza charge.paid com txid e valor", () => {
    const adapter = new LynxPixPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        {
          id: "evt_1",
          type: "charge.paid",
          data: {
            id: "ch_123",
            txid: "MT0123456789ABCDEF01234567",
            amount: 1990,
            status: "paid",
            pix_key: "cliente@exemplo.com.br",
          },
        },
        new Headers(),
      ),
    ).toEqual({
      pspPaymentId: "ch_123",
      txid: "MT0123456789ABCDEF01234567",
      amountCents: 1990,
      status: "paid",
      rawEventType: "charge.paid",
    });
  });

  it("charge.failed vira expired; charge.refunded vira refunded", () => {
    const adapter = new LynxPixPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        { id: "evt_2", type: "charge.failed", data: { id: "ch_9", status: "failed" } },
        new Headers(),
      ),
    ).toMatchObject({ pspPaymentId: "ch_9", status: "expired", rawEventType: "charge.failed" });
    expect(
      adapter.normalizeWebhookEvent(
        { id: "evt_3", type: "charge.refunded", data: { id: "ch_8", status: "refunded" } },
        new Headers(),
      ),
    ).toMatchObject({ pspPaymentId: "ch_8", status: "refunded" });
  });

  it("sem id da cobrança retorna null", () => {
    const adapter = new LynxPixPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        { id: "evt_4", type: "charge.paid", data: { status: "paid" } },
        new Headers(),
      ),
    ).toBeNull();
    expect(adapter.normalizeWebhookEvent(null, new Headers())).toBeNull();
  });
});

describe("verifyLynxWebhookSignature (HMAC-SHA256 do corpo exato)", () => {
  const secret = "segredo-webhook";
  const rawBody = '{"id":"evt_1","type":"charge.paid","data":{"id":"ch_123"}}';
  const valid = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");

  it("aceita a assinatura correta, com ou sem o prefixo sha256=", () => {
    expect(
      verifyLynxWebhookSignature({ rawBodyText: rawBody, signatureHeader: valid, secret }),
    ).toBe(true);
    expect(
      verifyLynxWebhookSignature({
        rawBodyText: rawBody,
        signatureHeader: `sha256=${valid}`,
        secret,
      }),
    ).toBe(true);
  });

  it("rejeita assinatura errada, corpo alterado e header ausente", () => {
    expect(
      verifyLynxWebhookSignature({
        rawBodyText: rawBody,
        signatureHeader: "0".repeat(64),
        secret,
      }),
    ).toBe(false);
    expect(
      verifyLynxWebhookSignature({
        rawBodyText: `${rawBody} `,
        signatureHeader: valid,
        secret,
      }),
    ).toBe(false);
    expect(
      verifyLynxWebhookSignature({ rawBodyText: rawBody, signatureHeader: null, secret }),
    ).toBe(false);
  });
});
