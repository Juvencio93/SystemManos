/**
 * Caixa Extra v1 — adaptador LynxPix (server-side only).
 *
 * 4ª opção de PSP do Caixa Extra v1 (decisão do Gabriel, 05/12/2026):
 * para comércios SEM conta PJ — a LynxPix aceita cadastro em CPF.
 * Taxa de recebimento PIX: R$ 1,00 + 1,5% por transação. A Lynx não é
 * banco nem instituição de pagamento — o processamento é da Only Up
 * Instituição de Pagamento LTDA.
 *
 * FATOS da documentação oficial (https://lynxpix.cc/docs), lida no
 * navegador do Gabriel em 05/12/2026 — a versão anterior deste arquivo
 * usava endpoints que NÃO existem (GET /charges, GET /pix-keys) e por
 * isso a validação falhava com 404 ("Não consegui validar agora"):
 *
 * - API REST. A raiz versionada é https://lynxpix.cc/api/v1 — os
 *   caminhos abaixo já incluem o /v1, então a base usada no código é
 *   https://lynxpix.cc/api (para não duplicar o /v1: a sonda é
 *   GET https://lynxpix.cc/api/v1/store). Não há base separada de
 *   sandbox: o ambiente é definido pela chave (lynx_test_… = testes,
 *   lynx_live_… = produção).
 * - Autenticação: header Authorization: Bearer <chave> (a doc cita
 *   X-API-Key como alternativa).
 * - Respostas JSON com envelope { data, error }; valores em centavos.
 * - Sonda de autenticação: GET /v1/store (permissão STORE:READ) — 200
 *   com data.mode "test"/"live" confirma chave válida; 401 = chave
 *   ausente/inválida/revogada/expirada; 403 = sem o escopo.
 * - Criar cobrança: POST /v1/pixQrCode/create (permissão PIX:CREATE),
 *   corpo { amountCents (mínimo 200 = R$ 2,00), description, expiresIn
 *   (segundos, padrão 3600), customer?, metadata }. O txid do ManosTech
 *   (26 caracteres) vai em metadata.txid — não há campo txid no corpo.
 *   Resposta data: { id ("chg_…"), kind ("pixQrCode"), status
 *   ("PENDING"), amount, netAmount, brCode (copia-e-cola),
 *   brCodeBase64 ("data:image/png;base64,…"), devMode, expiresAt,
 *   createdAt }. O pspPaymentId do passe é o id da cobrança (chg_…).
 * - Consultar cobrança: GET /v1/pixQrCode/check?id=chg_… (permissão
 *   PIX:READ) — o id vai como query param `id`. Resposta data: { id,
 *   status, amount, paidAt, payer {name, document, documentMasked,
 *   bank}, endToEndId }. Status em MAIÚSCULAS: PENDING, PAID, EXPIRED,
 *   FAILED, CANCELED, REFUNDED.
 * - LIMITAÇÃO CONHECIDA (auditoria Fase 3, item 18 — B6): a resposta
 *   do check NÃO traz metadata.txid — o txid do ManosTech (gravado em
 *   metadata.txid na criação) não volta na consulta. A trava 2 fica
 *   enfraquecida na LynxPix: a conferência é status + valor exato +
 *   psp_payment_id guardado no passe (a consulta é feita na conta da
 *   filial, então um pagamento de outra conta não aparece). Nada a
 *   fazer no código sem mudança da API LynxPix — registrado aqui para
 *   ninguém "corrigir" a ausência do txid achando que é bug.
 * - NÃO existe endpoint para listar chaves PIX da conta — chaves PIX
 *   são gerenciadas só pelo painel. A validação NÃO confere a chave
 *   Pix: o campo "Chave Pix" do formulário é só a referência da conta
 *   do estabelecimento, e a consulta não devolve chave de destino (a
 *   prova continua sendo a consulta na conta daquela filial, com o id
 *   da cobrança guardado no passe — trava 2).
 * - Webhook NÃO é necessário (ordem do Gabriel, 05/12): a venda
 *   funciona só com polling. Não existe endpoint para cadastrar
 *   webhook via API (só pelo painel); ensureWebhook é no-op e nada
 *   trava o salvamento por causa de webhook. A rota de webhook
 *   continua existindo para o caso de o dono configurar manualmente
 *   no painel: assinatura X-Lynx-Signature: t=<timestamp>,v1=<hmac>,
 *   HMAC-SHA256 hex de `${timestamp}.${corpo}` com o segredo whsec_…,
 *   tolerância de 5 min.
 * - Pagamento em sandbox pode ser simulado com
 *   POST /v1/pixQrCode/simulate-payment { id } — nada em teste move
 *   dinheiro real.
 * - Valor mínimo da cobrança: R$ 2,00 (200 centavos) — plano de
 *   R$ 1,00 é recusado com mensagem leiga na criação.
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

/** Raiz da API (sem o /v1 — os caminhos já incluem a versão). */
export const LYNXPIX_API_BASE = "https://lynxpix.cc/api";
const LYNXPIX_USER_AGENT = "ManosTech/1.0 (LynxPix API; server)";
/** Valor mínimo por PIX na LynxPix: R$ 2,00 (200 centavos). */
export const LYNXPIX_MIN_CHARGE_CENTS = 200;
/** Tolerância do timestamp da assinatura de webhook: 5 minutos. */
const LYNXPIX_WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;

export type LynxPixMode = "test" | "live";

/** Modo do ambiente a partir do prefixo da chave (lynx_test_… / lynx_live_…). */
export function lynxPixModeFromKey(accessToken: string | null | undefined): LynxPixMode | null {
  if (typeof accessToken === "string" && accessToken.startsWith("lynx_test_")) return "test";
  if (typeof accessToken === "string" && accessToken.startsWith("lynx_live_")) return "live";
  return null;
}

const LYNX_INVALID_TOKEN =
  "Não consegui validar a API key. Confira se é a chave da conta LynxPix do estabelecimento e tente de novo.";
const LYNX_MIN_AMOUNT =
  "O valor mínimo por PIX na LynxPix é R$ 2,00. Ajuste o preço do plano e tente de novo.";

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
  headers.set("Authorization", `Bearer ${accessToken}`);

  const response = await fetch(`${LYNXPIX_API_BASE}${endpoint}`, {
    ...options,
    headers,
    signal: options.signal ?? AbortSignal.timeout(30_000),
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    // Fase 3, item 18 (M8): o erro cru do PSP (status + corpo) fica no
    // log do servidor; o cliente só recebe a mensagem leiga.
    console.error(
      `[pix-psp:lynxpix] ${endpoint} → HTTP ${response.status}`,
      JSON.stringify(payload).slice(0, 500),
    );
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
  // Status da LynxPix em MAIÚSCULAS (PENDING, PAID, EXPIRED, FAILED,
  // CANCELED, REFUNDED); aceita minúsculas por tolerância.
  const normalized = typeof status === "string" ? status.trim().toUpperCase() : "";
  switch (normalized) {
    case "PAID":
      return "paid";
    case "REFUNDED":
      return "refunded";
    case "EXPIRED":
      return "expired";
    // FAILED / CANCELED: a cobrança nunca foi paga e não será — o QR
    // morreu. Não há estado "falhou" no passe; expiração é o
    // equivalente interno.
    case "FAILED":
    case "CANCELED":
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
  for (const field of ["brCode", "pix_copy_paste", "qr_code", "payload", "copy_paste"]) {
    const value = charge?.[field];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

function readChargeQrImage(charge: any): string | null {
  const value = charge?.brCodeBase64 ?? charge?.qr_code_base64 ?? charge?.qr_code_image;
  if (typeof value !== "string" || !value) return null;
  return value.startsWith("data:") ? value : `data:image/png;base64,${value}`;
}

function readChargeTxid(charge: any): string | null {
  const value = charge?.metadata?.txid ?? charge?.txid;
  return typeof value === "string" && value ? value : null;
}

/** Normaliza uma chave PIX para comparação (tira espaços e ignora caixa). */
export function normalizePixKeyForComparison(value: string | null | undefined): string {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

/**
 * Verifica a assinatura de webhook da LynxPix (formato documentado).
 * Header: `X-Lynx-Signature: t=<timestamp>,v1=<hmac>` — HMAC-SHA256
 * hexadecimal de `${timestamp}.${corpo}` com o segredo do webhook
 * (whsec_…), com tolerância de 5 minutos no timestamp (em segundos).
 * O formato antigo (HMAC do corpo exato, sem timestamp) NÃO é aceito.
 */
export function verifyLynxWebhookSignature(input: {
  rawBodyText: string;
  signatureHeader: string | null;
  secret: string;
  /** Para testes: instante de referência em ms (padrão: agora). */
  nowMs?: number;
}): boolean {
  const header = (input.signatureHeader ?? "").trim();
  if (!header || !input.secret) return false;
  const match = /(?:^|,)\s*t=(\d+)\s*,\s*v1=([0-9a-fA-F]+)\s*(?:,|$)/.exec(header);
  if (!match) return false;
  const timestamp = Number(match[1]);
  const received = (match[2] ?? "").toLowerCase();
  if (!Number.isFinite(timestamp)) return false;
  const nowMs = input.nowMs ?? Date.now();
  if (Math.abs(nowMs - timestamp * 1000) > LYNXPIX_WEBHOOK_TOLERANCE_MS) return false;
  const expected = createHmac("sha256", input.secret)
    .update(`${timestamp}.${input.rawBodyText}`, "utf8")
    .digest("hex");
  if (expected.length !== received.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(received, "utf8"));
  } catch {
    return false;
  }
}

export class LynxPixPixPspAdapter implements PixPspAdapter {
  readonly provider = "lynxpix" as const;

  async validateCredentials(input: {
    accessToken: string;
    pixKey?: string | null;
  }): Promise<{ ok: true; mode?: LynxPixMode } | { ok: false; error: string }> {
    // A chave Pix NÃO é conferida: a LynxPix não tem endpoint para
    // listar chaves PIX da conta (só pelo painel). A validação é só a
    // sonda GET /v1/store — ela prova que a chave vale e diz o modo
    // (test/live). Chave de testes (lynx_test_…) é ACEITA.
    try {
      const store = await fetchLynxPix({ accessToken: input.accessToken, endpoint: "/v1/store" });
      const mode =
        store?.mode === "live" || store?.mode === "test"
          ? (store.mode as LynxPixMode)
          : lynxPixModeFromKey(input.accessToken);
      return { ok: true, ...(mode ? { mode } : {}) };
    } catch (error) {
      if (error instanceof LynxPixApiError && (error.status === 401 || error.status === 403)) {
        return { ok: false, error: LYNX_INVALID_TOKEN };
      }
      return { ok: false, error: PIX_PSP_LEIGO_ERRORS.validationUnavailable };
    }
  }

  async createPixCharge(input: PixChargeInput & { accessToken: string }): Promise<PixCharge> {
    if (input.amountCents < LYNXPIX_MIN_CHARGE_CENTS) {
      throw new Error(LYNX_MIN_AMOUNT);
    }
    try {
      // A doc fixa expiresIn em segundos (padrão 3600); o QR do Caixa
      // Extra expira em 10 min — usa o menor entre o resto e o teto.
      const expiresInSeconds = Math.min(
        3600,
        Math.max(60, Math.floor((input.expiresAt.getTime() - Date.now()) / 1000)),
      );
      const charge = await fetchLynxPix({
        accessToken: input.accessToken,
        endpoint: "/v1/pixQrCode/create",
        options: {
          method: "POST",
          body: JSON.stringify({
            amountCents: input.amountCents,
            description: input.description,
            expiresIn: expiresInSeconds,
            metadata: { txid: input.txid },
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
        endpoint: `/v1/pixQrCode/check?id=${encodeURIComponent(input.pspPaymentId)}`,
      });
      const amount = typeof charge?.amount === "number" ? charge.amount : null;
      // A consulta não devolve chave PIX de destino nem txid garantido:
      // a prova é status + valor exato, com a cobrança identificada
      // pelo id guardado no passe (o motor só confere o txid quando a
      // API o devolve). A hora do pagamento (paidAt) vai para o paid_at
      // da baixa (Fase 3, item 16 — B11).
      return {
        status: mapLynxChargeStatus(charge?.status),
        amountCents: amount,
        txid: readChargeTxid(charge),
        pixKey: null,
        paidAt: typeof charge?.paidAt === "string" ? charge.paidAt : null,
      };
    } catch {
      throw new Error(PIX_PSP_LEIGO_ERRORS.statusFailed);
    }
  }

  async ensureWebhook(): Promise<{ webhookId: string | null; manualUrl?: string }> {
    // Webhook NÃO é necessário (ordem do Gabriel, 05/12): a venda
    // funciona só com polling, e a LynxPix não tem endpoint para
    // cadastrar webhook via API (só pelo painel). No-op de propósito:
    // nada é chamado aqui e nada trava o salvamento por causa de
    // webhook. A rota de webhook continua existindo para o caso de o
    // dono configurar manualmente no painel da LynxPix.
    return { webhookId: null };
  }

  normalizeWebhookEvent(rawBody: unknown, _headers: Headers): NormalizedPixEvent | null {
    // A assinatura (X-Lynx-Signature, formato t=<ts>,v1=<hmac>) é
    // validada na rota, antes daqui — este método só normaliza o
    // corpo. O evento é SÓ gatilho: a baixa só acontece após confirmar
    // status e valor na API oficial (trava 2). Sem o id da cobrança
    // no corpo, retorna null (evento ignorado).
    if (!rawBody || typeof rawBody !== "object") return null;
    const body = rawBody as {
      id?: unknown;
      type?: unknown;
      event?: unknown;
      data?: {
        id?: unknown;
        txid?: unknown;
        metadata?: { txid?: unknown } | null;
        amount?: unknown;
        status?: unknown;
        pix_key?: unknown;
        charge?: {
          id?: unknown;
          txid?: unknown;
          metadata?: { txid?: unknown } | null;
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
    const txid = readChargeTxid(charge);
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
