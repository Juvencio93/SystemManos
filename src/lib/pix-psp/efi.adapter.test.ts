// ---------------------------------------------------------------------------
// EFI Bank (Entrega 2) — adapter com mTLS + OAuth2
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, it, vi } from "vitest";
import * as forge from "node-forge";
import {
  EfiPixPspAdapter,
  parseEfiCertificate,
  EFI_API_BASE_PRODUCTION,
  EFI_API_BASE_SANDBOX,
} from "./efi.adapter";
import type { EfiHttpRequest, EfiHttpTransport } from "./efi.adapter";
import { pixPassWebhookUrl, type EfiCredentials } from "./types";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type EfiMockResult = { status: number; body: unknown };
type EfiMockHandler = (req: EfiHttpRequest) => EfiMockResult;

function mockEfiTransport(handler: EfiMockHandler): {
  transport: EfiHttpTransport;
  calls: EfiHttpRequest[];
} {
  const calls: EfiHttpRequest[] = [];
  const transport: EfiHttpTransport = async (req) => {
    calls.push(req);
    const result = handler(req);
    return { status: result.status, body: JSON.stringify(result.body) };
  };
  return { transport, calls };
}

function efiTransportBody(req: EfiHttpRequest): Record<string, unknown> {
  return JSON.parse(req.body ?? "{}") as Record<string, unknown>;
}

/** Certificado .p12 real (gerado com node-forge) para os testes. */
function makeEfiCertificateFixture(options?: {
  password?: string;
  notBefore?: Date;
  notAfter?: Date;
}): { p12Base64: string; pem: string; password: string } {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 1024 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = options?.notBefore ?? new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = options?.notAfter ?? new Date(Date.now() + 365 * 86_400_000);
  const attrs = [{ name: "commonName", value: "efi-teste" }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const password = options?.password ?? "senha-teste";
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password);
  const p12Base64 = forge.util.encode64(forge.asn1.toDer(p12Asn1).getBytes());
  const pem = forge.pki.certificateToPem(cert) + forge.pki.privateKeyToPem(keys.privateKey);
  return { p12Base64, pem, password };
}

const EFI_CERT = makeEfiCertificateFixture();
const EFI_CERT_EXPIRED = makeEfiCertificateFixture({
  notBefore: new Date(Date.now() - 400 * 86_400_000),
  notAfter: new Date(Date.now() - 30 * 86_400_000),
});

// Domínio errado citado na arquitetura — nunca pode ser chamado.
const WRONG_EFI_DOMAIN = "api." + "efi.com.br";

const EFI_FULL_SCOPES =
  "cob.write cob.read payloadlocation.read webhook.write webhook.read pix.read";

function efiCredentials(overrides?: Partial<EfiCredentials>): EfiCredentials {
  return {
    clientId: "client-id-teste",
    clientSecret: "client-secret-teste",
    certificate: EFI_CERT.p12Base64,
    certificatePassword: EFI_CERT.password,
    sandbox: true,
    ...overrides,
  };
}

function efiTokenBody(scopes: string = EFI_FULL_SCOPES): Record<string, unknown> {
  return {
    access_token: "token-efi-teste",
    token_type: "Bearer",
    expires_in: 3600,
    scope: scopes,
  };
}

/** Handler padrão: token OK + respostas por endpoint. */
function efiOkHandler(overrides?: {
  tokenScopes?: string;
  tokenStatus?: number;
  cobStatus?: string;
  cobBody?: Record<string, unknown>;
  evpKeys?: string[];
  qrcode?: Record<string, unknown>;
  devolucaoStatus?: string;
}): EfiMockHandler {
  return (req) => {
    const url = req.url;
    if (url.endsWith("/oauth/token")) {
      if (overrides?.tokenStatus) {
        return { status: overrides.tokenStatus, body: {} };
      }
      return { status: 200, body: efiTokenBody(overrides?.tokenScopes) };
    }
    if (url.includes("/v2/gn/evp")) {
      return { status: 200, body: { chaves: overrides?.evpKeys ?? [] } };
    }
    if (url.includes("/v2/loc/") && url.endsWith("/qrcode")) {
      return {
        status: 200,
        body: overrides?.qrcode ?? {
          qrcode: "000201EFI-TESTE",
          imagemQrcode: "data:image/png;base64,iVBORw0KGgo=",
        },
      };
    }
    if (url.includes("/v2/cob/") && req.method === "PUT") {
      return {
        status: 201,
        body: {
          txid: url.split("/v2/cob/")[1],
          status: "ATIVA",
          loc: { id: 789, location: "pix.example.com/qr/v2/abc", tipoCob: "cob" },
        },
      };
    }
    if (url.includes("/v2/cob/")) {
      const txid = url.split("/v2/cob/")[1] ?? "";
      return {
        status: 200,
        body: {
          txid,
          status: overrides?.cobStatus ?? "ATIVA",
          valor: { original: "19.90" },
          ...(overrides?.cobBody ?? {}),
        },
      };
    }
    if (url.includes("/devolucao/")) {
      return {
        status: 200,
        body: {
          id: "123ABC",
          rtrId: "D12345678202009091000abcde123456",
          valor: "19.90",
          status: overrides?.devolucaoStatus ?? "DEVOLVIDO",
        },
      };
    }
    if (url.includes("/v2/webhook/") && req.method === "PUT") {
      return { status: 201, body: {} };
    }
    throw new Error(`URL EFI não mockada: ${req.method} ${url}`);
  };
}

describe("EFI parseEfiCertificate", () => {
  it("lê .p12 válido e devolve a validade", () => {
    const info = parseEfiCertificate(EFI_CERT.p12Base64, EFI_CERT.password);
    expect(info.format).toBe("p12");
    expect(info.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("lê PEM (certificado + chave) e devolve a validade", () => {
    const info = parseEfiCertificate(EFI_CERT.pem);
    expect(info.format).toBe("pem");
    expect(info.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("senha errada do .p12 vira erro leigo de senha", () => {
    expect(() => parseEfiCertificate(EFI_CERT.p12Base64, "senha-errada")).toThrow(
      "senha do certificado EFI está incorreta",
    );
  });

  it("certificado vencido vira erro leigo de vencido", () => {
    expect(() =>
      parseEfiCertificate(EFI_CERT_EXPIRED.p12Base64, EFI_CERT_EXPIRED.password),
    ).toThrow("certificado EFI está vencido");
  });

  it("PEM sem chave privada vira erro leigo", () => {
    const certOnly = EFI_CERT.pem.split("-----BEGIN RSA PRIVATE KEY-----")[0] ?? "";
    expect(() => parseEfiCertificate(certOnly)).toThrow("sem a chave privada");
  });

  it("arquivo inválido vira erro leigo de leitura", () => {
    expect(() => parseEfiCertificate("bmFvLWUtY2VydGlmaWNhZG8=")).toThrow(
      "Não consegui ler o certificado EFI",
    );
  });
});

describe("EFI validateCredentials", () => {
  const pixKey = "71cdf9ba-c695-4e3c-b010-abb521a3f1be";

  it("valida com token OAuth2 + chave aleatória presente na conta", async () => {
    const { transport, calls } = mockEfiTransport(
      efiOkHandler({ evpKeys: [pixKey, "outra-chave"] }),
    );
    const adapter = new EfiPixPspAdapter({ transport });
    await expect(
      adapter.validateCredentials({
        accessToken: "",
        pixKey,
        efiCredentials: efiCredentials(),
      }),
    ).resolves.toEqual({ ok: true });
    // Sandbox usa a base de homologação; o domínio errado nunca aparece.
    expect(calls[0]?.url).toBe(`${EFI_API_BASE_SANDBOX}/oauth/token`);
    expect(calls.every((call) => call.url.startsWith(EFI_API_BASE_SANDBOX))).toBe(true);
    expect(calls.some((call) => call.url.includes(WRONG_EFI_DOMAIN))).toBe(false);
    // O token usa Basic client_id:client_secret + mTLS (pfx no agente).
    const tokenCall = calls[0]!;
    expect(tokenCall.headers?.["Authorization"]).toBe(
      `Basic ${Buffer.from("client-id-teste:client-secret-teste").toString("base64")}`,
    );
    expect(tokenCall.body).toContain("client_credentials");
    expect(tokenCall.agentOptions).toHaveProperty("pfx");
  });

  it("produção usa pix.api.efipay.com.br", async () => {
    const { transport, calls } = mockEfiTransport(efiOkHandler({ evpKeys: [pixKey] }));
    const adapter = new EfiPixPspAdapter({ transport });
    await expect(
      adapter.validateCredentials({
        accessToken: "",
        pixKey,
        efiCredentials: efiCredentials({ sandbox: false }),
      }),
    ).resolves.toEqual({ ok: true });
    expect(calls.every((call) => call.url.startsWith(EFI_API_BASE_PRODUCTION))).toBe(true);
  });

  it("escopo pix.send é rejeitado com o alerta vermelho de Envio de PIX", async () => {
    const { transport } = mockEfiTransport(
      efiOkHandler({ tokenScopes: `${EFI_FULL_SCOPES} pix.send` }),
    );
    const adapter = new EfiPixPspAdapter({ transport });
    const result = await adapter.validateCredentials({
      accessToken: "",
      pixKey,
      efiCredentials: efiCredentials(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Envio de PIX");
      expect(result.error).toContain("desmarque");
    }
  });

  it("escopo pix.write (pedir devolução/enviar) também é rejeitado", async () => {
    const { transport } = mockEfiTransport(
      efiOkHandler({ tokenScopes: `${EFI_FULL_SCOPES} pix.write` }),
    );
    const adapter = new EfiPixPspAdapter({ transport });
    const result = await adapter.validateCredentials({
      accessToken: "",
      pixKey,
      efiCredentials: efiCredentials(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Envio de PIX");
    }
  });

  it("escopo obrigatório faltando vira erro leigo nomeando o acesso", async () => {
    const { transport } = mockEfiTransport(
      efiOkHandler({ tokenScopes: "cob.write cob.read webhook.write webhook.read pix.read" }),
    );
    const adapter = new EfiPixPspAdapter({ transport });
    const result = await adapter.validateCredentials({
      accessToken: "",
      pixKey,
      efiCredentials: efiCredentials(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Falta liberar");
      expect(result.error).toContain("QR Code");
    }
  });

  it("401 no token vira erro leigo de credenciais", async () => {
    const { transport } = mockEfiTransport(efiOkHandler({ tokenStatus: 401 }));
    const adapter = new EfiPixPspAdapter({ transport });
    const result = await adapter.validateCredentials({
      accessToken: "",
      pixKey,
      efiCredentials: efiCredentials(),
    });
    expect(result).toEqual({
      ok: false,
      error:
        "Não consegui validar na EFI. Confira o client_id e o client_secret da aplicação e tente de novo.",
    });
  });

  it("certificado vencido falha antes de qualquer HTTP", async () => {
    const { transport, calls } = mockEfiTransport(efiOkHandler());
    const adapter = new EfiPixPspAdapter({ transport });
    const result = await adapter.validateCredentials({
      accessToken: "",
      pixKey,
      efiCredentials: efiCredentials({
        certificate: EFI_CERT_EXPIRED.p12Base64,
        certificatePassword: EFI_CERT_EXPIRED.password,
      }),
    });
    expect(result).toEqual({
      ok: false,
      error: "O certificado EFI está vencido. Gere um novo certificado na conta Efí e suba aqui.",
    });
    expect(calls).toHaveLength(0);
  });

  it("senha errada do certificado falha antes de qualquer HTTP", async () => {
    const { transport, calls } = mockEfiTransport(efiOkHandler());
    const adapter = new EfiPixPspAdapter({ transport });
    const result = await adapter.validateCredentials({
      accessToken: "",
      pixKey,
      efiCredentials: efiCredentials({ certificatePassword: "senha-errada" }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("senha do certificado EFI está incorreta");
    }
    expect(calls).toHaveLength(0);
  });

  it("chave aleatória ausente na conta vira erro leigo", async () => {
    const { transport } = mockEfiTransport(efiOkHandler({ evpKeys: ["outra-chave"] }));
    const adapter = new EfiPixPspAdapter({ transport });
    const result = await adapter.validateCredentials({
      accessToken: "",
      pixKey,
      efiCredentials: efiCredentials(),
    });
    expect(result).toEqual({
      ok: false,
      error: "Não encontrei essa chave Pix na conta Efí. Confira a chave Pix e tente de novo.",
    });
  });

  it("chave não-aleatória pula a lista evp (a EFI só lista aleatórias)", async () => {
    const { transport, calls } = mockEfiTransport(efiOkHandler());
    const adapter = new EfiPixPspAdapter({ transport });
    await expect(
      adapter.validateCredentials({
        accessToken: "",
        pixKey: "loja@exemplo.com",
        efiCredentials: efiCredentials(),
      }),
    ).resolves.toEqual({ ok: true });
    expect(calls.some((call) => call.url.includes("/v2/gn/evp"))).toBe(false);
  });
});

describe("EFI createPixCharge", () => {
  it("PUT /v2/cob/{txid} com chave e valor, depois QR via /v2/loc/{id}/qrcode", async () => {
    const { transport, calls } = mockEfiTransport(efiOkHandler());
    const adapter = new EfiPixPspAdapter({ transport });
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    const charge = await adapter.createPixCharge({
      amountCents: 1990,
      txid: "MT00ABCDEF1234567890ABCDEF12",
      expiresAt,
      description: "Wi-Fi 1 hora",
      pixKey: "71cdf9ba-c695-4e3c-b010-abb521a3f1be",
      accessToken: "",
      efiCredentials: efiCredentials(),
    });
    expect(charge).toEqual({
      pspPaymentId: "MT00ABCDEF1234567890ABCDEF12",
      txid: "MT00ABCDEF1234567890ABCDEF12",
      payload: "000201EFI-TESTE",
      qrCodeImage: "data:image/png;base64,iVBORw0KGgo=",
      expiresAt,
    });
    const cobCall = calls.find((call) => call.url.includes("/v2/cob/"));
    expect(cobCall?.method).toBe("PUT");
    expect(cobCall?.url).toBe(`${EFI_API_BASE_SANDBOX}/v2/cob/MT00ABCDEF1234567890ABCDEF12`);
    const cobBody = efiTransportBody(cobCall!);
    expect(cobBody["valor"]).toEqual({ original: "19.90" });
    expect(cobBody["chave"]).toBe("71cdf9ba-c695-4e3c-b010-abb521a3f1be");
    expect(cobBody["solicitacaoPagador"]).toBe("Wi-Fi 1 hora");
    expect(cobBody["calendario"]).toEqual({ expiracao: 600 });
    const qrCall = calls.find((call) => call.url.includes("/qrcode"));
    expect(qrCall?.url).toBe(`${EFI_API_BASE_SANDBOX}/v2/loc/789/qrcode`);
    expect(calls.some((call) => call.url.includes(WRONG_EFI_DOMAIN))).toBe(false);
  });

  it("sem chave Pix falha com erro leigo antes de chamar a API", async () => {
    const { transport, calls } = mockEfiTransport(efiOkHandler());
    const adapter = new EfiPixPspAdapter({ transport });
    await expect(
      adapter.createPixCharge({
        amountCents: 1000,
        txid: "MT00ABCDEF1234567890ABCDEF12",
        expiresAt: new Date(Date.now() + 600_000),
        accessToken: "",
        efiCredentials: efiCredentials(),
      }),
    ).rejects.toThrow("chave Pix do estabelecimento");
    expect(calls).toHaveLength(0);
  });
});

describe("EFI getPaymentStatus / verifyPayment (trava 2)", () => {
  it("mapeia ATIVA→pending, CONCLUIDA→paid, REMOVIDA→expired", async () => {
    const statusByTxid: Record<string, string> = {
      TXATIVA: "ATIVA",
      TXPAGA: "CONCLUIDA",
      TXREMOVIDA: "REMOVIDA_PELO_USUARIO_RECEBEDOR",
    };
    const { transport } = mockEfiTransport((req) => {
      if (req.url.endsWith("/oauth/token")) {
        return { status: 200, body: efiTokenBody() };
      }
      const txid = req.url.split("/v2/cob/")[1] ?? "";
      return {
        status: 200,
        body: { txid, status: statusByTxid[txid] ?? "ATIVA", valor: { original: "19.90" } },
      };
    });
    const adapter = new EfiPixPspAdapter({ transport });
    const creds = efiCredentials();
    await expect(
      adapter.getPaymentStatus({ accessToken: "", pspPaymentId: "TXATIVA", efiCredentials: creds }),
    ).resolves.toBe("pending");
    await expect(
      adapter.getPaymentStatus({ accessToken: "", pspPaymentId: "TXPAGA", efiCredentials: creds }),
    ).resolves.toBe("paid");
    await expect(
      adapter.getPaymentStatus({
        accessToken: "",
        pspPaymentId: "TXREMOVIDA",
        efiCredentials: creds,
      }),
    ).resolves.toBe("expired");
  });

  it("devolve status + valor exato + txid da API oficial", async () => {
    const { transport } = mockEfiTransport(efiOkHandler({ cobStatus: "CONCLUIDA" }));
    const adapter = new EfiPixPspAdapter({ transport });
    await expect(
      adapter.verifyPayment({
        accessToken: "",
        pspPaymentId: "MT00ABCDEF1234567890ABCDEF12",
        efiCredentials: efiCredentials(),
      }),
    ).resolves.toEqual({
      status: "paid",
      amountCents: 1990,
      txid: "MT00ABCDEF1234567890ABCDEF12",
    });
  });

  it("devolução total consultada em /v2/pix/{e2e}/devolucao vira refunded", async () => {
    const { transport, calls } = mockEfiTransport(
      efiOkHandler({
        cobStatus: "CONCLUIDA",
        cobBody: {
          pix: [
            {
              endToEndId: "E1803615022211340s08793XPJ",
              txid: "MT00ABCDEF1234567890ABCDEF12",
              valor: "19.90",
              devolucoes: [{ id: "123ABC", valor: "19.90", status: "DEVOLVIDO" }],
            },
          ],
        },
      }),
    );
    const adapter = new EfiPixPspAdapter({ transport });
    await expect(
      adapter.verifyPayment({
        accessToken: "",
        pspPaymentId: "MT00ABCDEF1234567890ABCDEF12",
        efiCredentials: efiCredentials(),
      }),
    ).resolves.toEqual({
      status: "refunded",
      amountCents: 1990,
      txid: "MT00ABCDEF1234567890ABCDEF12",
    });
    expect(
      calls.some((call) =>
        call.url.includes("/v2/pix/E1803615022211340s08793XPJ/devolucao/123ABC"),
      ),
    ).toBe(true);
  });

  it("devolução parcial não vira refunded", async () => {
    const { transport } = mockEfiTransport((req) => {
      if (req.url.endsWith("/oauth/token")) {
        return { status: 200, body: efiTokenBody() };
      }
      if (req.url.includes("/devolucao/")) {
        return {
          status: 200,
          body: { id: "123ABC", valor: "5.00", status: "DEVOLVIDO" },
        };
      }
      return {
        status: 200,
        body: {
          txid: "MT00ABCDEF1234567890ABCDEF12",
          status: "CONCLUIDA",
          valor: { original: "19.90" },
          pix: [
            {
              endToEndId: "E1803615022211340s08793XPJ",
              valor: "19.90",
              devolucoes: [{ id: "123ABC", valor: "5.00", status: "DEVOLVIDO" }],
            },
          ],
        },
      };
    });
    const adapter = new EfiPixPspAdapter({ transport });
    await expect(
      adapter.verifyPayment({
        accessToken: "",
        pspPaymentId: "MT00ABCDEF1234567890ABCDEF12",
        efiCredentials: efiCredentials(),
      }),
    ).resolves.toEqual({
      status: "paid",
      amountCents: 1990,
      txid: "MT00ABCDEF1234567890ABCDEF12",
    });
  });

  it("falha da API vira erro leigo, sem detalhe técnico", async () => {
    const { transport } = mockEfiTransport((req) => {
      if (req.url.endsWith("/oauth/token")) {
        return { status: 200, body: efiTokenBody() };
      }
      return { status: 503, body: {} };
    });
    const adapter = new EfiPixPspAdapter({ transport });
    await expect(
      adapter.verifyPayment({
        accessToken: "",
        pspPaymentId: "MT00ABCDEF1234567890ABCDEF12",
        efiCredentials: efiCredentials(),
      }),
    ).rejects.toThrow("Não consegui consultar o pagamento agora");
  });
});

describe("EFI ensureWebhook", () => {
  it("cadastra via PUT /v2/webhook/{chave} com x-skip-mtls-checking", async () => {
    const { transport, calls } = mockEfiTransport(efiOkHandler());
    const adapter = new EfiPixPspAdapter({ transport });
    await expect(
      adapter.ensureWebhook({
        accessToken: "",
        webhookUrl:
          "https://manostech-system.com.br/api/public/pix-pass-webhook/efi/branch-1?hmac=abc&ignorar=",
        webhookToken: "abc",
        pixKey: "71cdf9ba-c695-4e3c-b010-abb521a3f1be",
        efiCredentials: efiCredentials(),
      }),
    ).resolves.toEqual({ webhookId: "71cdf9ba-c695-4e3c-b010-abb521a3f1be" });
    const webhookCall = calls.find((call) => call.url.includes("/v2/webhook/"));
    expect(webhookCall?.method).toBe("PUT");
    expect(webhookCall?.headers?.["x-skip-mtls-checking"]).toBe("true");
    expect(efiTransportBody(webhookCall!)).toEqual({
      webhookUrl:
        "https://manostech-system.com.br/api/public/pix-pass-webhook/efi/branch-1?hmac=abc&ignorar=",
    });
  });

  it("falha por escopo devolve a URL manual para colar (nunca trava)", async () => {
    const { transport } = mockEfiTransport((req) => {
      if (req.url.endsWith("/oauth/token")) {
        return { status: 200, body: efiTokenBody() };
      }
      return { status: 403, body: {} };
    });
    const adapter = new EfiPixPspAdapter({ transport });
    const manualUrl =
      "https://manostech-system.com.br/api/public/pix-pass-webhook/efi/branch-1?hmac=abc&ignorar=";
    await expect(
      adapter.ensureWebhook({
        accessToken: "",
        webhookUrl: manualUrl,
        webhookToken: "abc",
        pixKey: "71cdf9ba-c695-4e3c-b010-abb521a3f1be",
        efiCredentials: efiCredentials(),
      }),
    ).resolves.toEqual({ webhookId: null, manualUrl });
  });
});

describe("EFI normalizeWebhookEvent", () => {
  it("sem pix retorna null", () => {
    const adapter = new EfiPixPspAdapter();
    expect(adapter.normalizeWebhookEvent({}, new Headers())).toBeNull();
    expect(adapter.normalizeWebhookEvent({ pix: [] }, new Headers())).toBeNull();
    expect(adapter.normalizeWebhookEvent(null, new Headers())).toBeNull();
  });

  it("normaliza pix com txid e valor como gatilho (pspPaymentId = txid)", () => {
    const adapter = new EfiPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        {
          pix: [
            {
              endToEndId: "E1803615022211340s08793XPJ",
              txid: "MT00ABCDEF1234567890ABCDEF12",
              valor: "19.90",
              chave: "71cdf9ba-c695-4e3c-b010-abb521a3f1be",
              horario: "2026-12-05T12:00:00.000Z",
            },
          ],
        },
        new Headers(),
      ),
    ).toEqual({
      pspPaymentId: "MT00ABCDEF1234567890ABCDEF12",
      txid: "MT00ABCDEF1234567890ABCDEF12",
      amountCents: 1990,
      status: "pending",
      rawEventType: "pix",
    });
  });

  it("pix sem txid (estático/avulso) retorna null", () => {
    const adapter = new EfiPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        { pix: [{ endToEndId: "E1803615022211340s08793XPJ", valor: "19.90" }] },
        new Headers(),
      ),
    ).toBeNull();
  });

  it("devolução total no evento vira refunded", () => {
    const adapter = new EfiPixPspAdapter();
    expect(
      adapter.normalizeWebhookEvent(
        {
          pix: [
            {
              endToEndId: "E1803615022211340s08793XPJ",
              txid: "MT00ABCDEF1234567890ABCDEF12",
              valor: "19.90",
              devolucoes: [{ id: "123ABC", valor: "19.90", status: "DEVOLVIDO" }],
            },
          ],
        },
        new Headers(),
      ),
    ).toEqual({
      pspPaymentId: "MT00ABCDEF1234567890ABCDEF12",
      txid: "MT00ABCDEF1234567890ABCDEF12",
      amountCents: 1990,
      status: "refunded",
      rawEventType: "pix",
    });
  });
});

describe("EFI pixPassWebhookUrl", () => {
  it("monta a URL real da rota, com a filial", () => {
    vi.stubEnv("VITE_SITE_URL", "");
    vi.stubEnv("VERCEL_URL", "");
    expect(pixPassWebhookUrl("efi", "123e4567-e89b-12d3-a456-426614174000")).toBe(
      "https://manostech-system.com.br/api/public/pix-pass-webhook/efi/123e4567-e89b-12d3-a456-426614174000",
    );
  });
});
