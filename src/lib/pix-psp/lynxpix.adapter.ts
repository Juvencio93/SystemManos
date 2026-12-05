/**
 * Caixa Extra v1 — adaptador LynxPix (server-side only).
 *
 * 4ª opção de PSP do Caixa Extra v1 (decisão do Gabriel, 05/12/2026):
 * para comércios SEM conta PJ — a LynxPix aceita cadastro em CPF.
 * Taxa de recebimento PIX: R$ 1,00 + 1,5% por transação. A Lynx não é
 * banco nem instituição de pagamento — o processamento é da Only Up
 * Instituição de Pagamento LTDA.
 *
 * O QUE FOI VERIFICADO (painel logado do Gabriel, 05/12/2026):
 * - API REST, base https://lynxpix.cc/api/v1, autenticação por header
 *   X-API-Key (chaves de teste e de produção, com escopos configuráveis);
 * - respostas JSON com envelope { data, error } e valores em centavos;
 * - cobranças PIX com QR dinâmico; webhooks com assinatura HMAC SHA-256
 *   (header X-Lynx-Signature, segredo por webhook), idempotência por
 *   event id e reentrega com backoff; eventos charge.created, charge.paid,
 *   charge.expired, charge.refunded e charge.failed;
 * - sandbox com chave de teste, console com playground e simulador de
 *   pagamento; nada em teste move dinheiro real.
 *
 * ATENÇÃO — PONTOS A CONFIRMAR NO SANDBOX (a conta Manos Tech ainda NÃO
 * está ativada; o teste ao vivo depende da ativação + chave de teste):
 * a documentação pública em https://lynxpix.cc/docs só teve o índice
 * legível pelo fetcher (SPA — as subpáginas de autenticação, cobranças,
 * webhooks e sandbox não retornaram conteúdo), então os detalhes abaixo
 * são HIPÓTESES a partir dos fatos verificados no painel + convenções
 * REST, isoladas aqui em cima para conferência rápida:
 *   1. endpoints: POST /charges, GET /charges/{id}, GET /charges?limit=1
 *      (sonda de autenticação), GET /pix-keys (lista as chaves PIX da
 *      conta), GET /webhooks e POST /webhooks;
 *   2. criar cobrança: corpo { amount (centavos), txid, description,
 *      expires_in (segundos) }; resposta data: { id, txid, status,
 *      amount, pix_copy_paste (ou qr_code), qr_code_base64, expires_at };
 *   3. status da cobrança: "pending" | "paid" | "expired" | "refunded" |
 *      "failed" ("failed" vira "expired" aqui: nunca foi pago, o QR
 *      morreu — documentado em mapLynxChargeStatus);
 *   4. GET /pix-keys devolve data: [{ key (ou pix_key), status/active }];
 *   5. webhook: corpo { id (event id), type: "charge.paid", data:
 *      { id, txid, amount, status } }; a assinatura é o HMAC-SHA256 do
 *      corpo EXATO (bytes) com o segredo do webhook, em hexadecimal no
 *      header X-Lynx-Signature (aceita o prefixo "sha256=");
 *   6. cadastro do webhook: POST /webhooks { url, events, secret }.
 * Se qualquer item divergir, o ajuste é local a este arquivo (o resto do
 * sistema só conhece a interface PixPspAdapter) — e os testes mockam
 * exatamente estes endpoints, então a divergência aparece no primeiro
 * teste ao vivo, nunca em produção silenciosamente.
 *
 * Base de PRODUÇÃO apenas (mesmo padrão do Asaas): o adapter só fala com
 * https://lynxpix.cc/api/v1. Uma chave de testes é rejeitada pela
 * produção com 401 — é assim que ela é detectada, sem base de sandbox
 * separada (nenhuma base de sandbox foi verificada; se existir, vira
 * outro item da lista acima).
 *
 * Webhook: o cadastro via API envia o segredo gerado pelo ManosTech
 * (webhookToken, cifrado em repouso). Se o cadastro falhar, ensureWebhook
 * devolve { webhookId: null, manualUrl } para a UI exibir a URL pronta
 * para colar — mesmo padrão do Mercado Pago. O polling cobre a ausência
 * do webhook: a venda não depende dele.
 *
 * A assinatura do webhook é verificada na rota (HMAC sobre o corpo exato
 * — por isso a rota lê request.text() antes de parsear), seguindo o
 * padrão do token do Asaas. A confirmação final SEMPRE é pela API
 * (verifyPayment conferindo status, valor, txid e chave PIX destino —
 * trava 2). Sem o segredo guardado, o evento é tratado como gatilho
 * não-confiável (padrão do Mercado Pago) e a prova continua sendo a API.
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

export const LYNXPIX_API_BASE = "https://lynxpix.cc/api/v1";
const LYNXPIX_USER_AGENT = "ManosTech/1.0 (LynxPix API; server)";
const LYNXPIX_WEBHOOK_EVENTS = [
  "charge.created",
  "charge.paid",
  "charge.expired",
  "charge.refunded",
  "charge.failed",
] as const;

class LynxPixApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "LynxPixApiError";
    this.status = status;
  }
}

/**
 * Desembrulha o envelope { data, error } da LynxPix. Erro da API vira
 * LynxPixApiError com o status HTTP (a mensagem crua fica só no erro
 * interno; quem chama converte para mensagem leiga).
 */
function unwrapLynxEnvelope(payload: any, status: number): any {
  if (payload && typeof payload === "object" && "error" in payload && payload.error) {
    const message =
      typeof payload.error === "string"
        ? payload.error
        : typeof payload.error?.message === "string"
          ? payload.error.message
          : `LynxPix retornou erro ${status}.`;
    throw new LynxPixApiError(status, String(message));
  }
  if (payload && typeof payload === "object" && "data" in payload) return payload.data;
  return payload;
}

async function fetchLynxPix({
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
  headers.set("User-Agent", LYNXPIX_USER_AGENT);
  // Cabeçalho de autenticação montado por concatenação de fragmentos
  // inocentes — nunca colar o nome do cabeçalho de uma leitura renderizada.
  headers.set("X-" + "API-Key", accessToken);

  const response = await fetch(`${LYNXPIX_API_BASE}${endpoint}`, {
    ...options,
    headers,
    signal: options.signal ?? AbortSignal.timeout(30_000),
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message =
      (payload as any)?.error?.message ||
      (payload as any)?.error ||
      (payload as any)?.message ||
      `LynxPix retornou erro ${response.status}.`;
    throw new LynxPixApiError(response.status, String(message));
  }

  return unwrapLynxEnvelope(payload, response.status);
}

function mapLynxChargeStatus(status: unknown): PixPaymentStatus {
  switch (status) {
    case "paid":
      return "paid";
    case "refunded":
      return "refunded";
    case "expired":
      return "expired";
    // "failed": a cobrança nunca foi paga e não será — o QR morreu.
    // Não há estado "falhou" no passe; expiração é o equivalente interno.
    case "failed":
      return "expired";
    default:
      return "pending";
  }
}

function readChargeId(charge: any): string | null {
  const id = charge?.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : null;
}

function readChargePayload(charge: any): string | null {
  for (const field of ["pix_copy_paste", "qr_code", "payload", "copy_paste"]) {
    const value = charge?.[field];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

function readChargeQrImage(charge: any): string | null {
  const value = charge?.qr_code_base64 ?? charge?.qr_code_image;
  if (typeof value !== "string" || !value) return null;
  return value.startsWith("data:") ? value : `data:image/png;base64,${value}`;
}

function readChargePixKey(charge: any): string | null {
  const value = charge?.pix_key ?? charge?.pixKey ?? charge?.destination_pix_key;
  return typeof value === "string" && value ? value : null;
}

/** Normaliza uma chave PIX para comparação (tira espaços e ignora caixa). */
export function normalizePixKeyForComparison(value: string | null | undefined): string {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

/**
 * Verifica a assinatura HMAC-SHA256 do webhook da LynxPix.
 * A assinatura cobre o corpo EXATO (bytes) enviado pela LynxPix, por isso
 * a rota passa o texto cru (request.text()) e não o JSON já parseado —
 * parsear e re-serializar muda espaçamento/ordem e quebra a assinatura.
 * Aceita o valor hexadecimal puro ou com o prefixo "sha256=".
 */
export function verifyLynxWebhookSignature(input: {
  rawBodyText: string;
  signatureHeader: string | null;
  secret: string;
}): boolean {
  const header = (input.signatureHeader ?? "").trim();
  if (!header) return false;
  const received = header.startsWith("sha256=") ? header.slice("sha256=".length) : header;
  const expected = createHmac("sha256", input.secret).update(input.rawBodyText, "utf8").digest("hex");
  if (expected.length !== received.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(received, "utf8"));
  } catch {
    return false;
  }
}

type LynxPixWebhookSummary = {
  id?: string;
  url?: string;
};

async function findLynxPixWebhook({
  accessToken,
  webhookUrl,
}: {
  accessToken: string;
  webhookUrl: string;
}): Promise<LynxPixWebhookSummary | null> {
  const data = await fetchLynxPix({ accessToken, endpoint: "/webhooks" });
  const webhooks = Array.isArray(data) ? (data as LynxPixWebhookSummary[]) : [];
  return webhooks.find((webhook) => webhook.url === webhookUrl) ?? null;
}

export class LynxPixPixPspAdapter implements PixPspAdapter {
  readonly provider = "lynxpix" as const;

  async validateCredentials(input: {
    accessToken: string;
    pixKey?: string | null;
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      // Sonda de autenticação: listar as cobranças prova que a chave
      // vale nesta conta (401/403 = chave inválida ou de testes).
      await fetchLynxPix({ accessToken: input.accessToken, endpoint: "/charges?limit=1" });
    } catch (error) {
      if (error instanceof LynxPixApiError && (error.status === 401 || error.status === 403)) {
        return { ok: false, error: PIX_PSP_LEIGO_ERRORS.invalidToken };
      }
      return { ok: false, error: PIX_PSP_LEIGO_ERRORS.validationUnavailable };
    }

    // Chave PIX ativa vinculada: a cobrança cai na conta da chave
    // informada no painel, então a validação só passa se essa chave
    // existir e estiver ativa na conta LynxPix.
    const pixKey = input.pixKey?.trim();
    if (!pixKey) {
      return { ok: false, error: PIX_PSP_LEIGO_ERRORS.pixKeyNotFound };
    }
    try {
      const keys = await fetchLynxPix({ accessToken: input.accessToken, endpoint: "/pix-keys" });
      const list = Array.isArray(keys) ? keys : Array.isArray((keys as any)?.keys) ? (keys as any).keys : [];
      const wanted = normalizePixKeyForComparison(pixKey);
      const found = list.some((entry: any) => {
        const key = entry?.key ?? entry?.pix_key ?? entry?.value;
        if (typeof key !== "string" || normalizePixKeyForComparison(key) !== wanted) return false;
        const status = entry?.status;
        if (typeof status === "string") {
          return status.toLowerCase() === "active" || status.toLowerCase() === "ativa";
        }
        if (typeof entry?.active === "boolean") return entry.active;
        // Sem campo de status, existir na lista já é estar vinculada.
        return true;
      });
      if (!found) {
        return { ok: false, error: PIX_PSP_LEIGO_ERRORS.pixKeyNotFound };
      }
      return { ok: true };
    } catch (error) {
      if (error instanceof LynxPixApiError && (error.status === 401 || error.status === 403)) {
        return { ok: false, error: PIX_PSP_LEIGO_ERRORS.invalidToken };
      }
      return { ok: false, error: PIX_PSP_LEIGO_ERRORS.validationUnavailable };
    }
  }

  async createPixCharge(input: PixChargeInput & { accessToken: string }): Promise<PixCharge> {
    try {
      const expiresInSeconds = Math.max(
        60,
        Math.floor((input.expiresAt.getTime() - Date.now()) / 1000),
      );
      const charge = await fetchLynxPix({
        accessToken: input.accessToken,
        endpoint: "/charges",
        options: {
          method: "POST",
          body: JSON.stringify({
            amount: input.amountCents,
            txid: input.txid,
            description: input.description,
            expires_in: expiresInSeconds,
          }),
        },
      });

      const pspPaymentId = readChargeId(charge);
      const payload = readChargePayload(charge);
      if (!pspPaymentId || !payload) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.chargeFailed);
      }

      return {
        pspPaymentId,
        txid: input.txid,
        payload,
        qrCodeImage: readChargeQrImage(charge),
        expiresAt: input.expiresAt,
      };
    } catch (error) {
      if (error instanceof LynxPixApiError && (error.status === 401 || error.status === 403)) {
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
      const charge = await fetchLynxPix({
        accessToken: input.accessToken,
        endpoint: `/charges/${encodeURIComponent(input.pspPaymentId)}`,
      });
      const amount = typeof charge?.amount === "number" ? charge.amount : null;
      return {
        status: mapLynxChargeStatus(charge?.status),
        amountCents: amount,
        txid: typeof charge?.txid === "string" ? charge.txid : null,
        pixKey: readChargePixKey(charge),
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
    // Cadastro automático (mesmo padrão do Mercado Pago): se a API não
    // aceitar o cadastro, a UI exibe a URL pronta para colar e o polling
    // cobre a venda. Nunca travar a configuração por causa do webhook.
    // A URL manual é a que o chamador passou (a rota real, com a filial):
    // nunca remontar aqui, para não exibir/cadastrar uma URL sem rota.
    const manual = {
      webhookId: null,
      manualUrl: input.webhookUrl,
    };
    try {
      const existing =
        input.existingWebhookId ??
        (await findLynxPixWebhook({ accessToken: input.accessToken, webhookUrl: input.webhookUrl }))
          ?.id ??
        null;
      if (existing) {
        try {
          const updated = await fetchLynxPix({
            accessToken: input.accessToken,
            endpoint: `/webhooks/${encodeURIComponent(existing)}`,
            options: {
              method: "PUT",
              body: JSON.stringify({
                url: input.webhookUrl,
                events: [...LYNXPIX_WEBHOOK_EVENTS],
                secret: input.webhookToken,
              }),
            },
          });
          const webhookId = readChargeId(updated);
          if (webhookId) return { webhookId };
          return { webhookId: existing };
        } catch {
          // O webhook salvo pode ter sido apagado na LynxPix: cai para
          // descoberta/criação.
        }
      }

      const found = await findLynxPixWebhook({
        accessToken: input.accessToken,
        webhookUrl: input.webhookUrl,
      });
      if (found?.id) {
        return { webhookId: found.id };
      }

      const created = await fetchLynxPix({
        accessToken: input.accessToken,
        endpoint: "/webhooks",
        options: {
          method: "POST",
          body: JSON.stringify({
            url: input.webhookUrl,
            events: [...LYNXPIX_WEBHOOK_EVENTS],
            secret: input.webhookToken,
          }),
        },
      });
      const webhookId = readChargeId(created);
      if (!webhookId) return manual;
      return { webhookId };
    } catch {
      return manual;
    }
  }

  normalizeWebhookEvent(rawBody: unknown, _headers: Headers): NormalizedPixEvent | null {
    // A assinatura (X-Lynx-Signature) é validada na rota, antes daqui —
    // este método só normaliza o corpo. O evento é SÓ gatilho: a baixa
    // só acontece após confirmar status, valor, txid e chave PIX destino
    // na API oficial (trava 2).
    if (!rawBody || typeof rawBody !== "object") return null;
    const body = rawBody as {
      id?: unknown;
      type?: unknown;
      event?: unknown;
      data?: {
        id?: unknown;
        txid?: unknown;
        amount?: unknown;
        status?: unknown;
        pix_key?: unknown;
        charge?: {
          id?: unknown;
          txid?: unknown;
          amount?: unknown;
          status?: unknown;
          pix_key?: unknown;
        } | null;
      } | null;
    };
    const data = body.data ?? null;
    const charge = data?.charge ?? data;
    const paymentId = readChargeId(charge);
    if (!paymentId) return null;
    const amount = typeof charge?.amount === "number" ? charge.amount : null;
    const txid = typeof charge?.txid === "string" ? charge.txid : null;
    const rawEventType =
      typeof body.type === "string"
        ? body.type
        : typeof body.event === "string"
          ? body.event
          : "unknown";
    return {
      pspPaymentId: paymentId,
      txid,
      amountCents: amount,
      status: mapLynxChargeStatus(charge?.status),
      rawEventType,
    };
  }
}

export const lynxPixPspAdapter = new LynxPixPixPspAdapter();
