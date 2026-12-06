/**
 * Caixa Extra v1 — adaptador Mercado Pago (server-side only).
 *
 * Base https://api.mercadopago.com, autenticação Bearer com o token de
 * produção do estabelecimento.
 *
 * Webhook: o cadastro da URL via API exige o app_id e, na prática,
 * frequentemente falha por escopo do token gerado pelo lojista
 * (ARQUITETURA.md §7.3). Por isso ensureWebhook tenta o cadastro SOMENTE
 * quando appId é informado e, em qualquer falha, devolve
 * { webhookId: null, manualUrl } para a UI exibir a URL pronta para colar —
 * nunca trava a configuração por causa do webhook. O polling cobre a
 * ausência do webhook: a venda não depende dele.
 *
 * Assinatura do webhook (x-signature): o header vem como `ts=...,v1=...`,
 * onde v1 é o HMAC-SHA256 da string canônica
 * `id:{data.id};request-id:{x-request-id};ts:{ts};` com o segredo de
 * assinatura do webhook (documentação oficial do Mercado Pago).
 * A assinatura aqui é SÓ filtro inicial: a confirmação final SEMPRE é pela
 * API (GET /v1/payments/{id} conferindo status, valor e external_reference
 * — trava 2). Sem o segredo, o evento é aceito como gatilho não-confiável
 * e a rota ainda precisa confirmar na API antes de dar baixa.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  NormalizedPixEvent,
  PixCharge,
  PixChargeInput,
  PixPaymentCheck,
  PixPaymentStatus,
  PixPspAdapter,
} from "./types";
import { PIX_PSP_LEIGO_ERRORS } from "./types";

const MERCADOPAGO_API_BASE = "https://api.mercadopago.com";
const MERCADOPAGO_USER_AGENT = "ManosTech/1.0 (Mercado Pago API; server)";

class MercadoPagoApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "MercadoPagoApiError";
    this.status = status;
  }
}

async function fetchMercadoPago({
  accessToken,
  endpoint,
  options = {},
}: {
  accessToken: string;
  endpoint: string;
  options?: RequestInit;
}): Promise<any> {
  const headers = new Headers(options.headers as HeadersInit | undefined);
  headers.set("Content-Type", "application/json");
  headers.set("User-Agent", MERCADOPAGO_USER_AGENT);
  headers.set("Authorization", `Bearer ${accessToken}`);

  const response = await fetch(`${MERCADOPAGO_API_BASE}${endpoint}`, {
    ...options,
    headers,
    signal: options.signal ?? AbortSignal.timeout(30_000),
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    // Fase 3, item 18 (M8): o erro cru do PSP (status + corpo) fica no
    // log do servidor; o cliente só recebe a mensagem leiga.
    console.error(
      `[pix-psp:mercadopago] ${endpoint} → HTTP ${response.status}`,
      JSON.stringify(payload).slice(0, 500),
    );
    // Mensagem crua da API fica só no erro interno (log do servidor).
    // Quem chama converte para mensagem leiga antes de responder.
    const message = payload?.message || `Mercado Pago retornou erro ${response.status}.`;
    throw new MercadoPagoApiError(response.status, String(message));
  }

  return payload;
}

function mapMercadoPagoPaymentStatus(status: unknown): PixPaymentStatus {
  switch (status) {
    case "approved":
      return "paid";
    case "refunded":
    case "charged_back":
      return "refunded";
    case "cancelled":
      return "expired";
    default:
      return "pending";
  }
}

function parseSignatureFields(signature: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const part of signature.split(",")) {
    const separatorIndex = part.indexOf("=");
    if (separatorIndex <= 0) continue;
    fields[part.slice(0, separatorIndex).trim()] = part.slice(separatorIndex + 1);
  }
  return fields;
}

function isValidMercadoPagoSignature(input: {
  headers: Headers;
  dataId: string;
  secret: string;
}): boolean {
  const fields = parseSignatureFields(input.headers.get("x-signature") ?? "");
  const requestId = input.headers.get("x-request-id") ?? "";
  const ts = fields["ts"];
  const v1 = fields["v1"];
  if (!ts || !v1 || !requestId) return false;
  const canonical = `id:${input.dataId};request-id:${requestId};ts:${ts};`;
  const expected = createHmac("sha256", input.secret).update(canonical).digest("hex");
  if (expected.length !== v1.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(v1, "utf8"));
  } catch {
    return false;
  }
}

export class MercadoPagoPixPspAdapter implements PixPspAdapter {
  readonly provider = "mercadopago" as const;

  async validateCredentials(input: {
    accessToken: string;
    pixKey?: string | null;
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await fetchMercadoPago({
        accessToken: input.accessToken,
        endpoint: "/v1/payments/search?limit=1",
      });
      return { ok: true };
    } catch (error) {
      if (error instanceof MercadoPagoApiError && (error.status === 401 || error.status === 403)) {
        return { ok: false, error: PIX_PSP_LEIGO_ERRORS.invalidToken };
      }
      return { ok: false, error: PIX_PSP_LEIGO_ERRORS.validationUnavailable };
    }
  }

  async createPixCharge(input: PixChargeInput & { accessToken: string }): Promise<PixCharge> {
    try {
      const payment = await fetchMercadoPago({
        accessToken: input.accessToken,
        endpoint: "/v1/payments",
        options: {
          method: "POST",
          body: JSON.stringify({
            transaction_amount: input.amountCents / 100,
            payment_method_id: "pix",
            external_reference: input.txid,
            description: input.description,
          }),
        },
      });

      const transactionData = payment?.point_of_interaction?.transaction_data;
      const qrCode = typeof transactionData?.qr_code === "string" ? transactionData.qr_code : null;
      const qrCodeBase64 =
        typeof transactionData?.qr_code_base64 === "string" ? transactionData.qr_code_base64 : null;
      if (payment?.id === undefined || payment?.id === null || !qrCode) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.chargeFailed);
      }

      return {
        pspPaymentId: String(payment.id),
        txid: input.txid,
        payload: qrCode,
        qrCodeImage: qrCodeBase64
          ? qrCodeBase64.startsWith("data:")
            ? qrCodeBase64
            : `data:image/png;base64,${qrCodeBase64}`
          : null,
        expiresAt: input.expiresAt,
      };
    } catch (error) {
      if (error instanceof MercadoPagoApiError && (error.status === 401 || error.status === 403)) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.invalidTokenForCharge);
      }
      if (error instanceof Error && error.message === PIX_PSP_LEIGO_ERRORS.chargeFailed) {
        throw error;
      }
      throw new Error(PIX_PSP_LEIGO_ERRORS.chargeFailed);
    }
  }

  async getPaymentStatus(input: {
    accessToken: string;
    pspPaymentId: string;
  }): Promise<PixPaymentStatus> {
    const check = await this.verifyPayment(input);
    return check.status;
  }

  async verifyPayment(input: {
    accessToken: string;
    pspPaymentId: string;
  }): Promise<PixPaymentCheck> {
    try {
      const payment = await fetchMercadoPago({
        accessToken: input.accessToken,
        endpoint: `/v1/payments/${encodeURIComponent(input.pspPaymentId)}`,
      });
      const amount =
        typeof payment?.transaction_amount === "number" ? payment.transaction_amount : null;
      return {
        status: mapMercadoPagoPaymentStatus(payment?.status),
        amountCents: amount === null ? null : Math.round(amount * 100),
        txid: typeof payment?.external_reference === "string" ? payment.external_reference : null,
        // Hora da aprovação no Mercado Pago (`date_approved`): sem ela
        // a venda conta no dia da baixa, não no dia do pagamento
        // (Fase 3, B11). Ausente (ainda não aprovado) vira null e o
        // motor usa a hora da baixa.
        paidAt: typeof payment?.date_approved === "string" ? payment.date_approved : null,
      };
    } catch {
      throw new Error(PIX_PSP_LEIGO_ERRORS.statusFailed);
    }
  }

  async ensureWebhook(input: {
    accessToken: string;
    webhookUrl: string;
    webhookToken: string;
    existingWebhookId?: string | null;
    appId?: string | null;
  }): Promise<{ webhookId: string | null; manualUrl?: string }> {
    // O Mercado Pago valida o webhook com o segredo de assinatura gerado no
    // painel dele, não com um token nosso — webhookToken não é usado aqui.
    // A URL manual é a que o chamador passou (a rota real, com a filial):
    // nunca remontar aqui, para não exibir/cadastrar uma URL sem rota.
    const manual = {
      webhookId: null,
      manualUrl: input.webhookUrl,
    };
    const appId = input.appId?.trim();
    if (!appId) return manual;

    try {
      const application = await fetchMercadoPago({
        accessToken: input.accessToken,
        endpoint: `/v1/applications/${encodeURIComponent(appId)}`,
        options: {
          method: "POST",
          body: JSON.stringify({ notification_url: input.webhookUrl }),
        },
      });
      const webhookId = typeof application?.id === "string" ? application.id : null;
      if (!webhookId) return manual;
      return { webhookId };
    } catch {
      // Cadastro automático falhou: a UI exibe a URL pronta para colar e o
      // polling cobre a venda. Nunca travar a configuração por isso.
      return manual;
    }
  }

  normalizeWebhookEvent(
    rawBody: unknown,
    headers: Headers,
    webhookSecret?: string,
  ): NormalizedPixEvent | null {
    if (!rawBody || typeof rawBody !== "object") return null;
    const body = rawBody as {
      type?: unknown;
      action?: unknown;
      data?: { id?: unknown } | null;
    };
    const dataId = body.data?.id;
    const pspPaymentId =
      typeof dataId === "string" || typeof dataId === "number" ? String(dataId) : null;
    if (!pspPaymentId) return null;

    if (webhookSecret) {
      const valid = isValidMercadoPagoSignature({
        headers,
        dataId: pspPaymentId,
        secret: webhookSecret,
      });
      if (!valid) return null;
    }

    // O corpo do webhook do Mercado Pago não traz o status final do
    // pagamento: o evento é só o gatilho e a rota confirma o status real
    // na API (trava 2). O txid e o valor também só existem na API —
    // external_reference não vem no webhook.
    const rawEventType =
      typeof body.action === "string"
        ? body.action
        : typeof body.type === "string"
          ? body.type
          : "unknown";
    return {
      pspPaymentId,
      txid: null,
      amountCents: null,
      status: "pending",
      rawEventType,
    };
  }
}

export const mercadoPagoPixPspAdapter = new MercadoPagoPixPspAdapter();
