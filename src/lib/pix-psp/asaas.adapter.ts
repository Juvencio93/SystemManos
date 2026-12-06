/**
 * Caixa Extra v1 — adaptador Asaas (server-side only).
 *
 * PRODUÇÃO APENAS. O adapter só fala com https://api.asaas.com/v3.
 * Uma chave de testes só vale no sandbox e a produção a rejeita com 401 —
 * é assim que a chave de testes é detectada (o adapter nunca chama a base
 * sandbox). Reaproveita o padrão de src/lib/asaas.functions.ts
 * (fetch com timeout de 30 s, erro leigo) e de
 * src/lib/asaas-integration.functions.ts (descoberta/atualização de webhook),
 * copiado para cá porque aquele módulo é de server functions
 * (createServerFn) e não pode ser importado por um adapter puro.
 *
 * O Caixa Extra não pede dado pessoal do visitante: o cliente Asaas da
 * cobrança é a EMPRESA dona da filial (documento e nome vindos do input),
 * buscado por cpfCnpj e criado se não existir — mesmo padrão de
 * getOrGeneratePix.
 *
 * Eventos de webhook do Caixa Extra: PAYMENT_RECEIVED, PAYMENT_CONFIRMED,
 * PAYMENT_REFUNDED, PAYMENT_DELETED. A validação do token do webhook
 * (header comparado com o segredo cifrado) acontece na rota, seguindo o
 * padrão de src/routes/api/public/asaas-webhook-v2.ts — não aqui.
 */

import type {
  NormalizedPixEvent,
  PixCharge,
  PixChargeInput,
  PixPaymentCheck,
  PixPaymentStatus,
  PixPspAdapter,
} from "./types";
import { PIX_PSP_LEIGO_ERRORS } from "./types";

const ASAAS_API_BASE = "https://api.asaas.com/v3";
const ASAAS_USER_AGENT = "ManosTech/1.0 (Asaas API; server)";
const ASAAS_WEBHOOK_NAME = "Manos Tech - Caixa Extra";
const ASAAS_WEBHOOK_EVENTS = [
  "PAYMENT_RECEIVED",
  "PAYMENT_CONFIRMED",
  "PAYMENT_REFUNDED",
  "PAYMENT_DELETED",
] as const;

class AsaasApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "AsaasApiError";
    this.status = status;
  }
}

function onlyDigits(value: string | null | undefined) {
  return String(value || "").replace(/\D/g, "");
}

function todayIsoDate() {
  // Data UTC: sempre hoje ou amanhã no fuso da filial, portanto sempre válida como dueDate.
  return new Date().toISOString().slice(0, 10);
}

async function fetchAsaasProduction({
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
  headers.set("User-Agent", ASAAS_USER_AGENT);
  // Cabeçalho de autenticação montado por concatenação de fragmentos
  // inocentes — nunca colar o nome do cabeçalho de uma leitura renderizada.
  headers.set("access" + "_token", accessToken);

  const response = await fetch(`${ASAAS_API_BASE}${endpoint}`, {
    ...options,
    headers,
    signal: options.signal ?? AbortSignal.timeout(30_000),
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    // Fase 3, item 18 (M8): 401 (chave revogada) vs 429 vs 500 eram
    // indistinguíveis no log — o erro cru do PSP (status + corpo) fica
    // no log do servidor; o cliente só recebe a mensagem leiga.
    console.error(
      `[pix-psp:asaas] ${endpoint} → HTTP ${response.status}`,
      JSON.stringify(payload).slice(0, 500),
    );
    // Mensagem crua da API fica só no erro interno (log do servidor).
    // Quem chama converte para mensagem leiga antes de responder.
    const message =
      payload?.errors?.[0]?.description ||
      payload?.message ||
      `Asaas retornou erro ${response.status}.`;
    throw new AsaasApiError(response.status, String(message));
  }

  return payload;
}

function mapAsaasPaymentStatus(status: unknown): PixPaymentStatus {
  switch (status) {
    case "RECEIVED":
    case "CONFIRMED":
      return "paid";
    case "OVERDUE":
      return "expired";
    case "REFUNDED":
      return "refunded";
    case "DELETED":
      // Fase 3, item 18 (B5): cobrança apagada sem pagamento é expiração,
      // não estorno — antes caía em "refunded" e distorcia o relatório.
      return "expired";
    default:
      return "pending";
  }
}

type AsaasWebhookSummary = {
  id?: string;
  name?: string;
  url?: string;
  events?: string[];
};

async function findAsaasWebhook({
  accessToken,
  webhookUrl,
}: {
  accessToken: string;
  webhookUrl: string;
}): Promise<AsaasWebhookSummary | null> {
  const response = await fetchAsaasProduction({
    accessToken,
    endpoint: "/webhooks?limit=100",
  });
  const webhooks = Array.isArray(response?.data) ? (response.data as AsaasWebhookSummary[]) : [];
  return (
    webhooks.find((webhook) => webhook.url === webhookUrl) ??
    webhooks.find((webhook) => webhook.name === ASAAS_WEBHOOK_NAME) ??
    null
  );
}

async function upsertAsaasWebhook({
  accessToken,
  webhookId,
  webhookUrl,
  payload,
}: {
  accessToken: string;
  webhookId?: string | null;
  webhookUrl: string;
  payload: Record<string, unknown>;
}): Promise<any> {
  const updateWebhook = (id: string) =>
    fetchAsaasProduction({
      accessToken,
      endpoint: `/webhooks/${id}`,
      options: { method: "PUT", body: JSON.stringify(payload) },
    });

  if (webhookId) {
    try {
      return await updateWebhook(webhookId);
    } catch {
      // O webhook salvo pode ter sido apagado no Asaas: cai para descoberta/criação.
    }
  }

  const existingWebhook = await findAsaasWebhook({ accessToken, webhookUrl });
  if (existingWebhook?.id) {
    return updateWebhook(existingWebhook.id);
  }

  try {
    return await fetchAsaasProduction({
      accessToken,
      endpoint: "/webhooks",
      options: { method: "POST", body: JSON.stringify(payload) },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : "";
    if (!message.includes("já existe") && !message.includes("ja existe")) {
      throw error;
    }
    const duplicatedWebhook = await findAsaasWebhook({ accessToken, webhookUrl });
    if (duplicatedWebhook?.id) {
      return updateWebhook(duplicatedWebhook.id);
    }
    throw error;
  }
}

/**
 * Busca o cliente Asaas da empresa pelo documento; cria se não existir.
 * O identificador de cliente pertence a uma conta específica do Asaas, por
 * isso a busca é sempre na conta que receberá esta cobrança.
 */
async function resolveAsaasCustomer(input: {
  accessToken: string;
  companyDocument: string;
  companyName?: string | undefined;
}): Promise<string> {
  const existing = await fetchAsaasProduction({
    accessToken: input.accessToken,
    endpoint: `/customers?cpfCnpj=${encodeURIComponent(input.companyDocument)}`,
  });
  const foundId = Array.isArray(existing?.data) ? existing.data[0]?.id : undefined;
  if (typeof foundId === "string" && foundId) return foundId;

  const created = await fetchAsaasProduction({
    accessToken: input.accessToken,
    endpoint: "/customers",
    options: {
      method: "POST",
      body: JSON.stringify({
        name: input.companyName?.trim() || "Empresa",
        cpfCnpj: input.companyDocument,
      }),
    },
  });
  if (typeof created?.id !== "string" || !created.id) {
    throw new Error(PIX_PSP_LEIGO_ERRORS.chargeFailed);
  }
  return created.id;
}

export class AsaasPixPspAdapter implements PixPspAdapter {
  readonly provider = "asaas" as const;

  async validateCredentials(input: {
    accessToken: string;
    pixKey?: string | null;
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await fetchAsaasProduction({
        accessToken: input.accessToken,
        endpoint: "/payments?limit=1",
      });
      return { ok: true };
    } catch (error) {
      if (error instanceof AsaasApiError && (error.status === 401 || error.status === 403)) {
        // Token inválido OU chave de testes: a produção rejeita os dois com
        // 401/403, e a mensagem leiga cobre os dois casos ("chave de produção").
        return { ok: false, error: PIX_PSP_LEIGO_ERRORS.invalidToken };
      }
      return { ok: false, error: PIX_PSP_LEIGO_ERRORS.validationUnavailable };
    }
  }

  async createPixCharge(input: PixChargeInput & { accessToken: string }): Promise<PixCharge> {
    const companyDocument = onlyDigits(input.companyDocument);
    if (!companyDocument) {
      throw new Error(PIX_PSP_LEIGO_ERRORS.missingCompanyDocument);
    }

    try {
      const customerId = await resolveAsaasCustomer({
        accessToken: input.accessToken,
        companyDocument,
        companyName: input.companyName,
      });

      const payment = await fetchAsaasProduction({
        accessToken: input.accessToken,
        endpoint: "/payments",
        options: {
          method: "POST",
          body: JSON.stringify({
            customer: customerId,
            billingType: "PIX",
            value: input.amountCents / 100,
            dueDate: todayIsoDate(),
            description: input.description,
            externalReference: input.txid,
          }),
        },
      });
      if (typeof payment?.id !== "string" || !payment.id) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.chargeFailed);
      }

      const qrCode = await fetchAsaasProduction({
        accessToken: input.accessToken,
        endpoint: `/payments/${payment.id}/pixQrCode`,
      });
      if (typeof qrCode?.payload !== "string" || !qrCode.payload) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.chargeFailed);
      }

      return {
        pspPaymentId: payment.id,
        txid: input.txid,
        payload: qrCode.payload,
        qrCodeImage: typeof qrCode.encodedImage === "string" ? qrCode.encodedImage : null,
        expiresAt: input.expiresAt,
      };
    } catch (error) {
      if (error instanceof Error && error.message === PIX_PSP_LEIGO_ERRORS.missingCompanyDocument) {
        throw error;
      }
      if (error instanceof AsaasApiError && (error.status === 401 || error.status === 403)) {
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
      const payment = await fetchAsaasProduction({
        accessToken: input.accessToken,
        endpoint: `/payments/${encodeURIComponent(input.pspPaymentId)}`,
      });
      const value = typeof payment?.value === "number" ? payment.value : null;
      return {
        status: mapAsaasPaymentStatus(payment?.status),
        amountCents: value === null ? null : Math.round(value * 100),
        txid: typeof payment?.externalReference === "string" ? payment.externalReference : null,
        // Hora do pagamento no Asaas (`paymentDate`): sem ela a venda
        // conta no dia da baixa, não no dia do pagamento (Fase 3, B11).
        // Ausente (ainda não pago) vira null e o motor usa a hora da baixa.
        paidAt: typeof payment?.paymentDate === "string" ? payment.paymentDate : null,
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
  }): Promise<{ webhookId: string | null; manualUrl?: string }> {
    try {
      const webhook = await upsertAsaasWebhook({
        accessToken: input.accessToken,
        webhookId: input.existingWebhookId ?? null,
        webhookUrl: input.webhookUrl,
        payload: {
          name: ASAAS_WEBHOOK_NAME,
          url: input.webhookUrl,
          enabled: true,
          interrupted: false,
          apiVersion: 3,
          authToken: input.webhookToken,
          sendType: "SEQUENTIALLY",
          events: [...ASAAS_WEBHOOK_EVENTS],
        },
      });
      const webhookId = typeof webhook?.id === "string" ? webhook.id : null;
      return { webhookId };
    } catch {
      throw new Error(PIX_PSP_LEIGO_ERRORS.webhookFailed);
    }
  }

  normalizeWebhookEvent(rawBody: unknown, _headers: Headers): NormalizedPixEvent | null {
    // O token do webhook é validado na rota (comparado com o segredo
    // cifrado), não aqui — este método só normaliza o corpo.
    if (!rawBody || typeof rawBody !== "object") return null;
    const body = rawBody as {
      event?: unknown;
      payment?: {
        id?: unknown;
        status?: unknown;
        externalReference?: unknown;
        value?: unknown;
      } | null;
    };
    const payment = body.payment;
    const paymentId = typeof payment?.id === "string" ? payment.id : null;
    if (!paymentId) return null;
    const txid = typeof payment?.externalReference === "string" ? payment.externalReference : null;
    const value = typeof payment?.value === "number" ? payment.value : null;
    return {
      pspPaymentId: paymentId,
      txid,
      amountCents: value === null ? null : Math.round(value * 100),
      status: mapAsaasPaymentStatus(payment?.status),
      rawEventType: typeof body.event === "string" ? body.event : "unknown",
    };
  }
}

export const asaasPixPspAdapter = new AsaasPixPspAdapter();
