/**
 * Caixa Extra v1 — motor PIX (PR 2).
 *
 * Orquestra a venda paga por PIX: criação da cobrança, polling de status,
 * webhook (gatilho + consulta à API do PSP + baixa — a migração do
 * webhook) e baixa idempotente. Server-side only.
 *
 * Travas aplicadas (ARQUITETURA.md §14):
 * - Trava 2: o webhook é SÓ gatilho — a baixa só acontece após confirmar
 *   status + valor exato + txid na API oficial do PSP (`verifyPayment`),
 *   com claim atômico de 30 s em `last_psp_sync_at` (RPC
 *   `claim_pix_pass_psp_sync`) antes da chamada externa, para webhook e
 *   polling se serializarem e não queimarem o rate-limit do PSP.
 * - Baixa idempotente pela RPC `settle_pix_pass` (PR 1): pagamento tardio
 *   em passe `expired`/`refunded` NÃO libera (a RPC devolve `ignored`);
 *   pagamento duplicado vira `duplicate`, nunca segundo passe ativo.
 * - Estorno: `verifyAndRefundPixPass` confirma `refunded` na API do PSP e
 *   marca o passe `refunded` pela RPC `refund_pix_pass` (migração da PR 2).
 *   O acesso cai em no máximo 2 h pela fatia do Session-Timeout (trava 4,
 *   decisão RADIUS — PR 3).
 *
 * Rate limits (§8.6, mesma RPC do portal `consume_portal_checkin_rate_limit`):
 * - create: 10/min por IP+MAC; status: 1 req/2 s por txid; redeem: 5/10 min
 *   por MAC (o resgate em si é PR 3 — o balde já fica definido aqui).
 * Fail-open no limitador (padrão de `public-rate-limit.ts`): se a RPC
 * falhar, o pedido segue e o erro vai para o log do servidor.
 *
 * Erros ao visitante: SEMPRE linguagem leiga, em pt-BR — nunca JSON
 * técnico nem detalhe de PSP (regra do projeto).
 *
 * O que NÃO está aqui (PR 3/4): portal pago, cortesia, resgate, decisão
 * RADIUS, relatório Caixa Extra, expurgo e kit .rsc.
 */

import { randomBytes } from "node:crypto";

import {
  applyBillingUnitFilter,
  type BillingUnitRef,
} from "@/lib/billing-unit";
import { decryptSecret } from "@/lib/crypto.server";
import { dispatchPixDmAfterSettle } from "@/lib/pix-dm.server";
import {
  getPixPspAdapter,
  normalizePixKeyForComparison,
  pixPspShortLabel,
  validatePlanAmountForPsp,
  type NormalizedPixEvent,
  type PixPaymentCheck,
  type PixPspProvider,
} from "@/lib/pix-psp";

/** QR expira em 10 min (spec §4, passo 5). */
export const PIX_PASS_QR_MINUTES = 10;
/** Claim atômico antes de consultar a API do PSP: 30 s (trava 2) —
 * tem que ser >= o timeout de 30 s dos adapters (Fase 3, item 17 — M7):
 * com 8 s, uma consulta lenta deixava um segundo chamador ganhar o
 * claim e consultar o PSP de novo. A janela vive na RPC
 * `claim_pix_pass_psp_sync` (migração da Fase 3); este número é o
 * espelho no código — manter os dois iguais. */
export const PIX_PASS_CLAIM_SECONDS = 30;
/** Timeout da verificação na reconexão (Fase 3, item 17 — M10): o portal
 * não pode travar 30 s esperando o PSP — com 5 s sem resposta, a página
 * carrega e o cron/polling confirmam depois. */
export const PIX_PASS_RECONNECT_VERIFY_TIMEOUT_MS = 5000;
/** Timeout da verificação no webhook (migração do webhook): a rota tem
 * que responder ao PSP em menos de 10 s no pior caso — com 5 s sem
 * resposta do PSP, o evento vira `error` no log e o pg_cron de 1 min
 * confirma a venda depois. Sem este teto, a consulta lenta do adapter
 * (30 s) segurava a resposta do webhook e o PSP reenviava o evento. */
export const PIX_WEBHOOK_VERIFY_TIMEOUT_MS = 5000;
/** Polling só consulta a API do PSP após 10 s sem webhook (§5.1). */
export const PIX_PASS_POLL_MIN_AGE_SECONDS = 10;

export const PIX_PASS_CREATE_LIMIT = 10;
export const PIX_PASS_CREATE_WINDOW_SECONDS = 60;
/** Teto por filial no create: 60/min (Fase 3, item 14 — M1). */
export const PIX_PASS_CREATE_BRANCH_LIMIT = 60;
export const PIX_PASS_CREATE_BRANCH_WINDOW_SECONDS = 60;
export const PIX_PASS_STATUS_LIMIT = 1;
export const PIX_PASS_STATUS_WINDOW_SECONDS = 2;
export const PIX_PASS_REDEEM_LIMIT = 5;
export const PIX_PASS_REDEEM_WINDOW_SECONDS = 600;
/** Webhook: 30/min por IP + corpo máx. 64 KB (Fase 3, item 14 — M2). */
export const PIX_WEBHOOK_LIMIT = 30;
export const PIX_WEBHOOK_WINDOW_SECONDS = 60;
export const PIX_WEBHOOK_MAX_BODY_BYTES = 65536;

export const PIX_PASS_LEIGO_ERRORS = {
  invalidData: "Dados inválidos. Confira e tente de novo.",
  unknownDevice: "Não consegui identificar o aparelho. Reconecte ao Wi-Fi e tente de novo.",
  planUnavailable: "Este plano não está mais disponível.",
  salesUnavailable: "A venda por PIX não está disponível nesta unidade no momento.",
  chargeFailed: "Não consegui gerar o PIX agora — tente de novo.",
  passNotFound: "Não encontrei este pagamento. Gere um novo código PIX.",
  tooManyAttempts: "Muitas tentativas. Aguarde um minuto e tente novamente.",
  pollTooFast: "Aguarde um instante e tente de novo.",
  unavailable: "Sistema indisponível no momento. Tente de novo em instantes.",
  // Fase 2 (auditoria A8): a sessão do portal cativo expirou (handoff de
  // 10 min) — só um Wi-Fi novo devolve o portal com handoff fresco.
  handoffExpired: "Sua sessão do portal expirou — desligue e ligue o Wi-Fi e abra o portal de novo.",
} as const;

// ---------------------------------------------------------------------------
// txid — gerado pelo ManosTech, 26 caracteres (padrão BACEN 26–35)
// ---------------------------------------------------------------------------

const TXID_HEX = "0123456789ABCDEF";

/**
 * txid de 26 caracteres: prefixo `MT` + 2 hex do id da filial + 22 hex
 * aleatórios (96 bits de entropia). Único global: a coluna `txid` tem
 * UNIQUE e a cobrança do PSP carrega o mesmo valor em `externalReference`.
 */
export function generatePixTxid(branchId: string): string {
  const branchHex = String(branchId || "").replace(/[^0-9a-fA-F]/g, "");
  const branchPart = (branchHex.slice(0, 2) || "00").toUpperCase();
  const entropy = randomBytes(11);
  let randomPart = "";
  for (const byte of entropy) {
    randomPart += TXID_HEX.charAt(byte >> 4) + TXID_HEX.charAt(byte & 0x0f);
  }
  return `MT${branchPart}${randomPart}`;
}

export function isValidPixTxid(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{26,35}$/.test(value);
}

// ---------------------------------------------------------------------------
// MAC — mesmo formato de normalizeMacAddress (hotspot-access.server.ts)
// ---------------------------------------------------------------------------

export function normalizePixMac(value: string | undefined | null): string | null {
  if (!value) return null;
  const hex = value.replace(/[^a-fA-F0-9]/g, "").toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex)) return null;
  return hex.match(/.{2}/g)?.join(":") ?? null;
}

// ---------------------------------------------------------------------------
// IP do cliente + rate limit
// ---------------------------------------------------------------------------

export function getPixClientIp(request: Request): string {
  return (
    request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("cf-connecting-ip")?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

export function pixRateLimitBucket(
  kind: "create" | "status" | "redeem" | "webhook",
  key: string,
): string {
  return `pix_pass_${kind}:${key}`;
}

// Fase 3, item 14 (M1): o balde do create é por IP, NÃO por MAC — o MAC
// vem no corpo e o atacante gira ele para abrir um balde novo (10/min
// cada). Atrás de NAT vários clientes compartilham o IP, mas 10/min por
// IP + 60/min por filial dão folga de sobra para compra real (cada compra
// leva ~30 s de interação do cliente).
export function pixCreateRateLimitBucket(ip: string): string {
  return pixRateLimitBucket("create", ip);
}

export function pixCreateBranchRateLimitBucket(branchId: string): string {
  return pixRateLimitBucket("create", `branch:${branchId}`);
}

export function pixGrantRateLimitBucket(kind: "grace" | "paid", ip: string): string {
  return `pix_pass_grant_${kind}:${ip}`;
}

export function pixWebhookRateLimitBucket(ip: string): string {
  return pixRateLimitBucket("webhook", ip);
}

export function pixStatusRateLimitBucket(txid: string): string {
  return pixRateLimitBucket("status", txid);
}

export function pixRedeemRateLimitBucket(mac: string): string {
  return pixRateLimitBucket("redeem", mac);
}

/** Consome 1 tentativa do balde. Falha da RPC = fail-open (segue). */
export async function consumePixRateLimit(
  admin: any,
  bucket: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  try {
    const { data, error } = await admin.rpc("consume_portal_checkin_rate_limit", {
      p_bucket_key: bucket,
      p_limit: limit,
      p_window_seconds: windowSeconds,
    });
    if (error) {
      console.error("[pix-pass] rate limiter error:", error);
      return true;
    }
    return data === true;
  } catch (error) {
    console.error("[pix-pass] rate limiter error:", error);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Tipos das linhas do banco (campos usados pelo motor)
// ---------------------------------------------------------------------------

export type PixPassStatus = "pending" | "paid" | "expired" | "refunded";

export type PixPassRow = {
  id: string;
  company_id: string;
  branch_id: string;
  plan_id: string | null;
  plan_name: string | null;
  duration_minutes: number | null;
  download_kbps: number | null;
  upload_kbps: number | null;
  amount_cents: number | null;
  psp_provider: PixPspProvider;
  psp_payment_id: string | null;
  txid: string;
  last_psp_sync_at: string | null;
  pix_payload: string | null;
  pix_qr_image: string | null;
  status: PixPassStatus;
  mac_address: string | null;
  ip_address: string | null;
  device_type: string | null;
  rescue_code: string | null;
  rescue_code_used_at: string | null;
  grace_granted_at: string | null;
  grace_count: number | null;
  paid_at: string | null;
  expires_at: string | null;
  qr_expires_at: string | null;
  refunded_at: string | null;
  /** Por qual caminho veio a baixa: polling | webhook | cron | reconnect | manual (Fase 3, item 17 — M12). */
  settled_by: string | null;
  created_at: string;
};

export type BranchPixConfigRow = {
  id: string;
  company_id: string;
  branch_id: string;
  psp_provider: PixPspProvider | null;
  access_token_encrypted: string | null;
  webhook_token_encrypted: string | null;
  /** Segredo do webhook LynxPix (whsec_…) colado pelo dono (Fase 1, A6). */
  lynxpix_webhook_secret_encrypted: string | null;
  pix_key: string | null;
  status: string;
};

export const PIX_PASS_COLUMNS =
  "id, company_id, branch_id, plan_id, plan_name, duration_minutes, download_kbps, upload_kbps, amount_cents, psp_provider, psp_payment_id, txid, last_psp_sync_at, pix_payload, pix_qr_image, status, mac_address, ip_address, device_type, rescue_code, rescue_code_used_at, grace_granted_at, grace_count, paid_at, expires_at, qr_expires_at, refunded_at, settled_by, created_at";

export const PIX_CONFIG_COLUMNS =
  "id, company_id, branch_id, psp_provider, access_token_encrypted, webhook_token_encrypted, lynxpix_webhook_secret_encrypted, pix_key, status";

export async function findPixPassByTxid(admin: any, txid: string): Promise<PixPassRow | null> {
  const { data, error } = await admin
    .from("wifi_paid_passes")
    .select(PIX_PASS_COLUMNS)
    .eq("txid", txid)
    .maybeSingle();
  if (error) throw error;
  return (data as PixPassRow | null) ?? null;
}

export async function findPixPassByPspPaymentId(
  admin: any,
  provider: PixPspProvider,
  pspPaymentId: string,
): Promise<PixPassRow | null> {
  const { data, error } = await admin
    .from("wifi_paid_passes")
    .select(PIX_PASS_COLUMNS)
    .eq("psp_provider", provider)
    .eq("psp_payment_id", pspPaymentId)
    .maybeSingle();
  if (error) throw error;
  return (data as PixPassRow | null) ?? null;
}

/**
 * Passe pago ativo de um MAC na filial (PR 3, portal pago e RADIUS):
 * o mais longevo, para a reconexão "sem pagar de novo" e para a tela de
 * "Você já tem Wi-Fi pago". Um MAC rotacionado não encontra o passe —
 * é o caso do resgate por código.
 */
export async function findActivePixPassForMac(
  admin: any,
  unit: BillingUnitRef,
  mac: string,
  now: Date = new Date(),
): Promise<PixPassRow | null> {
  const { data, error } = await applyBillingUnitFilter(
    admin.from("wifi_paid_passes").select(PIX_PASS_COLUMNS),
    unit,
  )
    .eq("mac_address", mac)
    .eq("status", "paid")
    .gt("expires_at", now.toISOString())
    .order("expires_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  return data as PixPassRow;
}

/**
 * Passe pendente recente de um MAC na filial (PR #267): o mais recente
 * criado há no máximo 2 h — mesma janela da passada do cron. Serve à
 * confirmação na reconexão: ao abrir o portal, o servidor verifica esse
 * passe na API do PSP e dá baixa se já foi pago.
 */
export async function findRecentPendingPixPassesForMac(
  admin: any,
  unit: BillingUnitRef,
  mac: string,
  now: Date = new Date(),
): Promise<PixPassRow[]> {
  const since = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
  const { data, error } = await applyBillingUnitFilter(
    admin.from("wifi_paid_passes").select(PIX_PASS_COLUMNS),
    unit,
  )
    .eq("mac_address", mac)
    .eq("status", "pending")
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(5);
  if (error || !Array.isArray(data)) return [];
  return data as PixPassRow[];
}

export async function findRecentPendingPixPassForMac(
  admin: any,
  unit: BillingUnitRef,
  mac: string,
  now: Date = new Date(),
): Promise<PixPassRow | null> {
  const passes = await findRecentPendingPixPassesForMac(admin, unit, mac, now);
  return passes[0] ?? null;
}

export async function findBranchPixConfig(
  admin: any,
  unit: BillingUnitRef,
): Promise<BranchPixConfigRow | null> {
  const { data, error } = await applyBillingUnitFilter(
    admin.from("branch_pix_configs").select(PIX_CONFIG_COLUMNS),
    unit,
  ).maybeSingle();
  if (error) throw error;
  return (data as BranchPixConfigRow | null) ?? null;
}

export type StuckPendingPixPass = {
  txid: string;
  planName: string | null;
  amountCents: number;
  createdAt: string;
  /** PSP da venda — o antigo, quando a filial trocou de PSP. */
  oldProvider: PixPspProvider;
  oldProviderLabel: string;
};

/**
 * Passes `pending` que a baixa automática nunca vai confirmar porque a
 * configuração atual não tem como consultá-los — o mesmo motivo
 * `config_unavailable` do `loadPspAccessToken`: sem config, config
 * inativa/sem token, ou PSP da venda diferente do PSP atual da filial
 * (troca de PSP órfã). A condição é lida das colunas que já existem
 * (nenhum campo novo no banco) e só vale na janela de baixa (24 h):
 * fora dela o passe já não baixa mais.
 */
export async function findStuckPendingPixPasses(
  admin: any,
  unit: BillingUnitRef,
  config: {
    psp_provider: PixPspProvider | string | null;
    status: string;
    access_token_encrypted: string | null;
  } | null,
): Promise<StuckPendingPixPass[]> {
  const since = new Date(
    Date.now() - PIX_PASS_SETTLE_WINDOW_HOURS * 60 * 60 * 1000,
  ).toISOString();
  const { data, error } = await applyBillingUnitFilter(
    admin.from("wifi_paid_passes").select("txid, plan_name, amount_cents, created_at, psp_provider"),
    unit,
  )
    .eq("status", "pending")
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error || !Array.isArray(data)) return [];
  const stuck = (
    data as {
      txid: string;
      plan_name: string | null;
      amount_cents: number;
      created_at: string;
      psp_provider: PixPspProvider;
    }[]
  ).filter((pass) => {
    if (!config) return true;
    if (config.status !== "active" || !config.access_token_encrypted) return true;
    return pass.psp_provider !== config.psp_provider;
  });
  return stuck.map((pass) => ({
    txid: pass.txid,
    planName: pass.plan_name,
    amountCents: pass.amount_cents,
    createdAt: pass.created_at,
    oldProvider: pass.psp_provider,
    oldProviderLabel: pixPspShortLabel(pass.psp_provider),
  }));
}

/** Confere o mínimo do PSP ativo da filial ao salvar o plano (Fase 3,
 * item 19 — M11). Sem config de recebimento, não há PSP ativo — nada a
 * validar (o plano pode ser criado antes de configurar o recebimento).
 * Vive aqui (.server), não no .functions.ts: a validação usa o banco e
 * quebraria o build do cliente se fosse chamada de função comum
 * exportada do .functions.ts (lição do item 13). */
export async function assertPlanAmountForBranch(
  admin: any,
  unit: BillingUnitRef | null,
  amountCents: number,
): Promise<void> {
  if (!unit) return;
  const config = await findBranchPixConfig(admin, unit);
  if (!config?.psp_provider) return;
  const message = validatePlanAmountForPsp(config.psp_provider, amountCents);
  if (message) throw new Error(message);
}

// ---------------------------------------------------------------------------
// Resposta pública de status (o que o portal pago mostra)
// ---------------------------------------------------------------------------

export type PublicPixPassStatus = {
  txid: string;
  status: PixPassStatus;
  planName: string | null;
  amountCents: number | null;
  qrExpiresAt: string | null;
  /** Segundos restantes do QR (0 quando expirado). */
  qrSecondsLeft: number;
  /** Segundos restantes do passe pago (0 quando não pago/expirado). */
  passSecondsLeft: number;
  expiresAt: string | null;
  /**
   * Código de resgate — só depois de pago E só quando o chamador provar
   * vínculo com o passe (Fase 1, A2): o txid está no QR/copia-e-cola e
   * no histórico do navegador, então ele sozinho não autoriza ver o
   * código. Sem `includeRescueCode`, devolve null.
   */
  rescueCode: string | null;
  /**
   * Código PIX + imagem do QR — só enquanto `pending` E só quando o
   * chamador provar vínculo com o passe (Fase 2, M14): é o botão
   * "Mostrar meu QR novamente" da tela de aguardo, quando o QR não foi
   * restaurado da sessionStorage. Sem `includePixPayload`, devolve null.
   */
  pixPayload: string | null;
  pixQrImage: string | null;
};

export function toPublicPixPassStatus(
  pass: PixPassRow,
  now: Date = new Date(),
  opts?: { includeRescueCode?: boolean; includePixPayload?: boolean },
): PublicPixPassStatus {
  const nowMs = now.getTime();
  const qrExpiresMs = pass.qr_expires_at ? Date.parse(pass.qr_expires_at) : NaN;
  const expiresMs = pass.expires_at ? Date.parse(pass.expires_at) : NaN;
  return {
    txid: pass.txid,
    status: pass.status,
    planName: pass.plan_name,
    amountCents: pass.amount_cents,
    qrExpiresAt: pass.qr_expires_at,
    qrSecondsLeft:
      pass.status === "pending" && Number.isFinite(qrExpiresMs)
        ? Math.max(0, Math.floor((qrExpiresMs - nowMs) / 1000))
        : 0,
    passSecondsLeft:
      pass.status === "paid" && Number.isFinite(expiresMs)
        ? Math.max(0, Math.floor((expiresMs - nowMs) / 1000))
        : 0,
    expiresAt: pass.expires_at,
    rescueCode:
      pass.status === "paid" && opts?.includeRescueCode ? pass.rescue_code : null,
    pixPayload:
      pass.status === "pending" && opts?.includePixPayload ? pass.pix_payload : null,
    pixQrImage:
      pass.status === "pending" && opts?.includePixPayload ? pass.pix_qr_image : null,
  };
}

// ---------------------------------------------------------------------------
// Reuso do QR pendente (Fase 0, auditoria C4)
// ---------------------------------------------------------------------------

/**
 * Um passe `pending` só é reutilizável enquanto o QR ainda está vivo: o
 * cliente pode ter a tela aberta e o pagamento em voo. QR vencido não
 * reutiliza — a criação segue normal (o passe antigo continua baixável
 * pelo cron/reconexão se foi pago; expirar aqui mataria a baixa tardia).
 */
export function isReusablePendingPixPass(
  pass: { status?: string | null; qr_expires_at?: string | null } | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!pass || pass.status !== "pending" || !pass.qr_expires_at) return false;
  return Date.parse(pass.qr_expires_at) > now.getTime();
}

// ---------------------------------------------------------------------------
// Expiração preguiçosa do QR (sem sweep: o status marca ao consultar)
// ---------------------------------------------------------------------------

export async function expirePixPassIfQrElapsed(
  admin: any,
  pass: PixPassRow,
  now: Date = new Date(),
): Promise<PixPassRow> {
  if (pass.status !== "pending" || !pass.qr_expires_at) return pass;
  if (Date.parse(pass.qr_expires_at) > now.getTime()) return pass;
  const { data, error } = await admin
    .from("wifi_paid_passes")
    .update({ status: "expired", updated_at: now.toISOString() })
    .eq("id", pass.id)
    .select(PIX_PASS_COLUMNS)
    .single();
  if (error || !data) {
    console.error("[pix-pass] lazy QR expiry error:", error);
    return { ...pass, status: "expired" };
  }
  return data as PixPassRow;
}

// ---------------------------------------------------------------------------
// Verificação na API do PSP + baixa idempotente (trava 2)
// ---------------------------------------------------------------------------

export type SettlePixPassOutcome =
  | { outcome: "applied"; expiresAt: string | null }
  | { outcome: "duplicate" }
  | { outcome: "ignored"; reason: string }
  | {
      outcome: "not_verified";
      reason:
        | "claim_lost"
        | "config_unavailable"
        | "psp_unavailable"
        | "psp_timeout"
        | "not_paid"
        | "amount_mismatch"
        | "txid_mismatch"
        | "pix_key_mismatch";
    }
  | { outcome: "refunded" };

export type RefundPixPassOutcome =
  | { outcome: "refunded" }
  | { outcome: "duplicate" }
  | { outcome: "ignored"; reason: string }
  | {
      outcome: "not_verified";
      reason: "claim_lost" | "config_unavailable" | "psp_unavailable" | "psp_timeout" | "not_refunded" | "pix_key_mismatch";
    };

type SettleRpcResult = {
  result?: string;
  expires_at?: string | null;
};

function mapSettleRpcResult(rpc: SettleRpcResult | null, lateReason: string): SettlePixPassOutcome {
  if (!rpc || typeof rpc.result !== "string") {
    return { outcome: "ignored", reason: "settle_unavailable" };
  }
  if (rpc.result === "applied") {
    return { outcome: "applied", expiresAt: rpc.expires_at ?? null };
  }
  if (rpc.result === "duplicate") return { outcome: "duplicate" };
  if (rpc.result === "ignored") return { outcome: "ignored", reason: lateReason };
  return { outcome: "ignored", reason: rpc.result };
}

/**
 * Claim atômico de 30 s (RPC `claim_pix_pass_psp_sync`, migração da
 * Fase 3 — era 8 s na PR 2):
 * só quem ganhar o claim consulta a API do PSP. Webhook e polling
 * concorrentes se serializam aqui — sem isso, 3 polls juntos disparariam
 * 3 GETs na API do PSP antes da primeira dar baixa.
 */
export async function claimPixPassSync(admin: any, txid: string): Promise<boolean> {
  const { data, error } = await admin.rpc("claim_pix_pass_psp_sync", {
    p_txid: txid,
  });
  if (error) {
    console.error("[pix-pass] claim error:", error);
    return false;
  }
  return data === true;
}

async function loadPspAccessToken(
  admin: any,
  pass: PixPassRow,
): Promise<{ adapterProvider: PixPspProvider; accessToken: string; pixKey: string | null } | null> {
  const config = await findBranchPixConfig(admin, {
    companyId: pass.company_id,
    branchId: pass.branch_id,
  });
  if (!config || config.status !== "active" || !config.access_token_encrypted) {
    return null;
  }
  if (config.psp_provider !== pass.psp_provider) {
    // A filial trocou de PSP depois da venda: o passe antigo continua
    // válido e a confirmação usa o PSP gravado no passe (§7.1), mas o
    // token atual é do PSP novo — sem token do PSP antigo, não há como
    // confirmar. O polling/webhook registra e o suporte resolve com o txid.
    return null;
  }
  let accessToken: string | null;
  try {
    accessToken = decryptSecret(config.access_token_encrypted) as string | null;
  } catch {
    return null;
  }
  if (!accessToken) return null;
  return { adapterProvider: pass.psp_provider, accessToken, pixKey: config.pix_key };
}

/** Confere status + valor exato + txid da API do PSP contra o passe. */
export function checkPixPaymentMatchesPass(
  check: PixPaymentCheck,
  pass: PixPassRow,
): "match" | "amount_mismatch" | "txid_mismatch" | "not_paid" {
  if (check.status !== "paid") return "not_paid";
  // Fase 3, item 18 (B4): valor ausente não é "sem o que conferir" —
  // Asaas, Mercado Pago e LynxPix devolvem o valor no check. Sem valor,
  // não dá para provar que o pagamento é o do passe.
  if (check.amountCents === null) return "amount_mismatch";
  if (pass.amount_cents !== null && check.amountCents !== pass.amount_cents) {
    return "amount_mismatch";
  }
  // txid ausente: Asaas e Mercado Pago devolvem o txid; a LynxPix não
  // devolve (limitação documentada, B6) — só ela segue condicional.
  if (check.txid === null && pass.psp_provider !== "lynxpix") return "txid_mismatch";
  if (check.txid !== null && check.txid !== pass.txid) return "txid_mismatch";
  return "match";
}

/**
 * Confere a chave PIX de destino devolvida pela API do PSP contra a chave
 * da filial (trava 2). LIMITAÇÃO ACEITA (não é um bug de um adapter):
 * NENHUM adapter devolve a chave no `verifyPayment` hoje — Asaas,
 * Mercado Pago e LynxPix devolvem `pixKey: null` e a LynxPix nem tem
 * endpoint para listar chaves. Com um dos lados nulo, esta função
 * devolve true e a conferência não acontece: a prova real da baixa é a
 * consulta com o token da conta do estabelecimento daquela filial +
 * valor exato + txid. Se um PSP passar a devolver a chave, a conferência
 * volta a valer sozinha, sem mudar o motor.
 */
export function checkPixKeyMatches(
  check: PixPaymentCheck,
  expectedPixKey: string | null | undefined,
): boolean {
  const reported = normalizePixKeyForComparison(check.pixKey ?? null);
  const expected = normalizePixKeyForComparison(expectedPixKey ?? null);
  if (!reported || !expected) return true;
  return reported === expected;
}

/**
 * Verifica o pagamento na API do PSP e dá baixa idempotente via
 * `settle_pix_pass`. Nunca libera a partir do payload do webhook: o
 * chamador passa só o passe — a prova vem da API oficial.
 *
 * Pagamento tardio (passe já `expired`/`refunded`) NÃO libera: a guarda
 * aqui e a RPC devolvem `ignored`.
 */
/** Por qual caminho a baixa veio (Fase 3, item 17 — M12): gravado em
 * `wifi_paid_passes.settled_by` pela RPC `settle_pix_pass`. */
export type PixSettleSource = "polling" | "webhook" | "cron" | "reconnect" | "manual";

export async function verifyAndSettlePixPass(
  admin: any,
  pass: PixPassRow,
  options?: { source?: PixSettleSource; verifyTimeoutMs?: number },
): Promise<SettlePixPassOutcome> {
  if (pass.status !== "pending") {
    return { outcome: "ignored", reason: `status_${pass.status}` };
  }
  if (!pass.psp_payment_id) {
    return { outcome: "not_verified", reason: "not_paid" };
  }

  const claimed = await claimPixPassSync(admin, pass.txid);
  if (!claimed) {
    // Claim perdido: outra entrega (retentativa do webhook, polling ou
    // cron) pode já ter dado baixa. Re-ler o passe: se já está pago, a
    // entrega atual é duplicata — não erro. Só quando continua pendente
    // é que o claim perdido significa "outro processo está verificando".
    const fresh = await findPixPassByTxid(admin, pass.txid);
    if (fresh?.status === "paid") return { outcome: "duplicate" };
    if (fresh && fresh.status !== "pending") {
      return { outcome: "ignored", reason: `status_${fresh.status}` };
    }
    return { outcome: "not_verified", reason: "claim_lost" };
  }

  const credentials = await loadPspAccessToken(admin, pass);
  if (!credentials) {
    return { outcome: "not_verified", reason: "config_unavailable" };
  }

  let check: PixPaymentCheck;
  try {
    const adapter = getPixPspAdapter(credentials.adapterProvider);
    const verifyPromise = adapter.verifyPayment({
      accessToken: credentials.accessToken,
      pspPaymentId: pass.psp_payment_id,
    });
    // Timeout curto (Fase 3, item 17 — M10): a reconexão e o webhook
    // passam verifyTimeoutMs — o portal não pode travar esperando o PSP
    // e a rota de webhook tem que responder em menos de 10 s. A
    // consulta continua em segundo plano no adapter (o próprio abort
    // de 30 s dele vale); o cron/polling confirmam depois.
    check = options?.verifyTimeoutMs
      ? await Promise.race([
          verifyPromise,
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error("pix_verify_timeout")), options.verifyTimeoutMs),
          ),
        ])
      : await verifyPromise;
  } catch (error) {
    if (error instanceof Error && error.message === "pix_verify_timeout") {
      return { outcome: "not_verified", reason: "psp_timeout" };
    }
    console.error("[pix-pass] PSP verify error:", error);
    return { outcome: "not_verified", reason: "psp_unavailable" };
  }

  if (check.status === "refunded") {
    const refunded = await refundPixPassByPaymentId(admin, pass);
    if (refunded.outcome === "refunded") return { outcome: "refunded" };
    return { outcome: "ignored", reason: "refund_failed" };
  }

  const match = checkPixPaymentMatchesPass(check, pass);
  if (match !== "match") {
    if (match === "amount_mismatch" || match === "txid_mismatch") {
      console.error(
        `[pix-pass] PSP check mismatch (${match}) txid=${pass.txid} psp_payment_id=${pass.psp_payment_id}`,
      );
    }
    return { outcome: "not_verified", reason: match };
  }

  if (!checkPixKeyMatches(check, credentials.pixKey)) {
    console.error(
      `[pix-pass] PSP check pix_key mismatch txid=${pass.txid} psp_payment_id=${pass.psp_payment_id}`,
    );
    return { outcome: "not_verified", reason: "pix_key_mismatch" };
  }

  // Hora do pagamento no PSP (Fase 3, item 16 — B11): a venda conta no
  // dia do pagamento, não no dia da baixa. Só vale se parsear e não for
  // no futuro — senão a RPC usa a hora da baixa (coalesce p_paid_at).
  const paidAtMs = check.paidAt ? Date.parse(check.paidAt) : Number.NaN;
  const paidAt =
    Number.isFinite(paidAtMs) && paidAtMs <= Date.now()
      ? new Date(paidAtMs).toISOString()
      : null;
  const { data, error } = await admin.rpc("settle_pix_pass", {
    p_txid: pass.txid,
    p_psp_payment_id: pass.psp_payment_id,
    p_amount_cents: pass.amount_cents,
    p_paid_at: paidAt,
    p_settled_by: options?.source ?? null,
  });
  if (error) {
    console.error("[pix-pass] settle error:", error);
    return { outcome: "ignored", reason: "settle_unavailable" };
  }
  const outcome = mapSettleRpcResult(data as SettleRpcResult | null, "late_payment");
  if (outcome.outcome === "applied" || outcome.outcome === "duplicate") {
    // PR 2 — commit antes do dispatch: a baixa commitou na RPC acima, só
    // agora o DM pode derrubar a cortesia (senão o re-auth leria dado
    // stale e concederia outra cortesia). Best-effort: se o DM não for
    // enfileirado, a baixa segue — o poller da VPS e o heartbeat cobrem.
    // Cobre os 5 caminhos de baixa (webhook, cron, polling, reconnect,
    // manual): todos passam por aqui.
    await dispatchPixDmAfterSettle(admin, pass);
  }
  return outcome;
}

export type SettlePendingPixPassesSummary = {
  checked: number;
  settled: number;
  refunded: number;
  stillPending: number;
  /** Pendentes expirados pelo sweep (QR morto há mais de 2 h, PSP disse não pago). */
  expired: number;
  errors: number;
  /** Cada passe que ficou pendente, com o motivo (Fase 3, item 17 — M6):
   * sem isso, uma passada cortada some sem rastro de qual txid travou. */
  stillPendingDetails: Array<{ txid: string; reason: string }>;
};

/**
 * Janela da passada do cron (Fase 1, A5): 24 h — o QR dura 10 min, mas
 * o pagamento pode chegar depois (o cliente paga no banco e a baixa
 * tardia ainda vale). Antes era 2 h e o pagamento após a janela nunca
 * dava baixa.
 */
export const PIX_PASS_SETTLE_WINDOW_HOURS = 24;

/** Estorno (Fase 1, A4): passes pagos conferidos de novo nas últimas 24 h. */
export const PIX_PASS_REFUND_CHECK_WINDOW_HOURS = 24;

/**
 * Sweep (Fase 1, A5): QR morto há mais de 2 h. A cobrança do PSP morre
 * junto com o QR (10 min), então nenhum pagamento pode chegar depois.
 */
export const PIX_PASS_SWEEP_QR_DEAD_MINUTES = 120;

/**
 * Confirmação automática do Caixa Extra (PR #267): o cron da Vercel
 * (1 min) confere os passes pendentes na API do PSP e dá baixa — sem
 * depender da página do portal, que morre quando a cortesia dá internet
 * (o Android fecha o navegador do portal cativo; o cliente paga no banco
 * e não há página para voltar e confirmar).
 *
 * - Janela: passes `pending` criados há no máximo 24 h (Fase 1, A5 — o
 *   QR dura 10 min, mas o pagamento pode chegar depois; a verificação
 *   antes da expiração preguiçosa ainda baixa — mesma regra da rota de
 *   status).
 * - Estorno (Fase 1, A4): a mesma passada re-confere os passes `paid`
 *   recentes ainda válidos na API do PSP — sem webhook, é o único
 *   caminho que detecta o estorno (a LynxPix não tem webhook).
 * - Sweep (Fase 1, A5): pendente com QR morto há mais de 2 h e com o
 *   PSP afirmando "não pago" vira `expired` — sem isso, pendente velho
 *   fica em `pending` para sempre. Só o "not_paid" afirmativo expira:
 *   falha de PSP ou claim perdido NÃO expira (o pagamento pode ter
 *   acontecido e a verificação ter falhado). O update é guardado por
 *   `status = pending`, então uma baixa concorrente do portal não é
 *   sobrescrita.
 * - Lote: no máximo 5 por passada e por lista (Fase 3, item 17 — M6):
 *   20 verificações sequenciais de até 30 s cada podiam estourar a
 *   função (600 s+) e a passada cortada sumia sem resumo. O resumo
 *   agora traz cada txid que ficou pendente, com o motivo.
 * - Idempotente: `verifyAndSettlePixPass` usa o claim de 30 s e a RPC
 *   `settle_pix_pass` é idempotente — a passada pode rodar junto com o
 *   polling do portal sem duplicar a baixa.
 * - Falha de um passe (PSP fora, config ausente) não trava os outros.
 */
export async function settlePendingPixPasses(
  admin: any,
  options?: {
    now?: Date;
    limit?: number;
    verify?: (admin: any, pass: PixPassRow) => Promise<SettlePixPassOutcome>;
    verifyRefund?: (admin: any, pass: PixPassRow) => Promise<RefundPixPassOutcome>;
  },
): Promise<SettlePendingPixPassesSummary> {
  const now = options?.now ?? new Date();
  const limit = options?.limit ?? 5;
  const verify =
    options?.verify ?? ((a: any, p: PixPassRow) => verifyAndSettlePixPass(a, p, { source: "cron" }));
  const verifyRefund = options?.verifyRefund ?? verifyAndRefundPixPass;
  const summary: SettlePendingPixPassesSummary = {
    checked: 0,
    settled: 0,
    refunded: 0,
    stillPending: 0,
    expired: 0,
    errors: 0,
    stillPendingDetails: [],
  };
  const since = new Date(
    now.getTime() - PIX_PASS_SETTLE_WINDOW_HOURS * 60 * 60 * 1000,
  ).toISOString();
  const { data, error } = await admin
    .from("wifi_paid_passes")
    .select(
      "id, company_id, branch_id, plan_id, plan_name, duration_minutes, download_kbps, upload_kbps, amount_cents, psp_provider, psp_payment_id, txid, last_psp_sync_at, pix_payload, pix_qr_image, status, mac_address, ip_address, device_type, rescue_code, qr_expires_at, paid_at, created_at",
    )
    .eq("status", "pending")
    .gte("created_at", since)
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error || !Array.isArray(data)) {
    console.error("[pix-pass] settle-pending list error:", error);
    return { ...summary, errors: 1 };
  }
  const sweepBeforeMs =
    now.getTime() - PIX_PASS_SWEEP_QR_DEAD_MINUTES * 60 * 1000;
  const sweepableTxids: string[] = [];
  for (const pass of data as PixPassRow[]) {
    summary.checked += 1;
    try {
      const outcome = await verify(admin, pass);
      if (outcome.outcome === "applied" || outcome.outcome === "duplicate") {
        summary.settled += 1;
      } else if (outcome.outcome === "refunded") {
        summary.refunded += 1;
      } else {
        summary.stillPending += 1;
        summary.stillPendingDetails.push({
          txid: pass.txid,
          reason:
            outcome.outcome === "not_verified" ? outcome.reason : outcome.outcome,
        });
        if (outcome.outcome === "not_verified" && outcome.reason === "not_paid") {
          const qrMs = pass.qr_expires_at ? Date.parse(pass.qr_expires_at) : NaN;
          if (Number.isFinite(qrMs) && qrMs < sweepBeforeMs) {
            sweepableTxids.push(pass.txid);
          }
        }
      }
    } catch (err) {
      console.error("[pix-pass] settle-pending pass error:", pass.txid, err);
      summary.errors += 1;
      summary.stillPending += 1;
      summary.stillPendingDetails.push({ txid: pass.txid, reason: "error" });
    }
  }

  // Passada de estorno (A4): passes pagos recentes ainda válidos.
  const refundSince = new Date(
    now.getTime() - PIX_PASS_REFUND_CHECK_WINDOW_HOURS * 60 * 60 * 1000,
  ).toISOString();
  const { data: paidData, error: paidError } = await admin
    .from("wifi_paid_passes")
    .select(
      "id, company_id, branch_id, plan_id, plan_name, duration_minutes, download_kbps, upload_kbps, amount_cents, psp_provider, psp_payment_id, txid, last_psp_sync_at, pix_payload, pix_qr_image, status, mac_address, ip_address, device_type, rescue_code, qr_expires_at, paid_at, created_at",
    )
    .eq("status", "paid")
    .gte("paid_at", refundSince)
    .gt("expires_at", now.toISOString())
    .order("paid_at", { ascending: true })
    .limit(limit);
  if (paidError) {
    console.error("[pix-pass] settle-pending paid list error:", paidError);
    summary.errors += 1;
  } else if (Array.isArray(paidData)) {
    for (const pass of paidData as PixPassRow[]) {
      summary.checked += 1;
      try {
        const outcome = await verifyRefund(admin, pass);
        if (outcome.outcome === "refunded" || outcome.outcome === "duplicate") {
          summary.refunded += 1;
        }
        // Pago e não estornado: nada a contar (não é "stillPending").
        // A1 — reconciliação: passe pago válido com cortesia ainda ativa
        // e sem pedido de DM (enqueue falhou no applied, NAK virou done
        // indevido etc.) reenfileira aqui, 1x por passada do cron. O
        // UNIQUE (pass_id, grant_id) torna idempotente: pedido existente
        // vira duplicate e nada muda.
        if (outcome.outcome !== "refunded") {
          await dispatchPixDmAfterSettle(admin, pass, now);
        }
      } catch (err) {
        console.error("[pix-pass] settle-pending refund error:", pass.txid, err);
        summary.errors += 1;
      }
    }
  }

  // Sweep (A5): expira os pendentes confirmados não pagos com QR morto.
  if (sweepableTxids.length > 0) {
    const { error: sweepError } = await admin
      .from("wifi_paid_passes")
      .update({ status: "expired", updated_at: now.toISOString() })
      .eq("status", "pending")
      .in("txid", sweepableTxids);
    if (sweepError) {
      console.error("[pix-pass] settle-pending sweep error:", sweepError);
      summary.errors += 1;
    } else {
      summary.expired = sweepableTxids.length;
    }
  }
  return summary;
}

export type PixPurgeSummary = { purgedPasses: number; purgedHandoffs: number };

/**
 * Expurgo (Fase 3, item 18 — B2): pendentes com mais de 24 h nunca mais
 * são conferidos (a janela do cron é 24 h) — viram `expired` em vez de
 * acumular `pending` para sempre; handoffs expirados são apagados. Roda
 * a cada passada do job (1 min): os dois comandos são idempotentes e
 * filtrados por tempo. Falha de expurgo nunca derruba a baixa — só loga.
 */
export async function purgeExpiredPixData(
  admin: any,
  now: Date = new Date(),
): Promise<PixPurgeSummary> {
  const result: PixPurgeSummary = { purgedPasses: 0, purgedHandoffs: 0 };
  const before = new Date(
    now.getTime() - PIX_PASS_SETTLE_WINDOW_HOURS * 60 * 60 * 1000,
  ).toISOString();
  try {
    const { data, error } = await admin
      .from("wifi_paid_passes")
      .update({ status: "expired", updated_at: now.toISOString() })
      .eq("status", "pending")
      .lt("created_at", before)
      .select("id");
    if (error) {
      console.error("[pix-pass] purge passes error:", error);
    } else if (Array.isArray(data)) {
      result.purgedPasses = data.length;
    }
  } catch (error) {
    console.error("[pix-pass] purge passes error:", error);
  }
  try {
    const { data, error } = await admin
      .from("hotspot_portal_handoffs")
      .delete()
      .lt("expires_at", now.toISOString())
      .select("id");
    if (error) {
      console.error("[pix-pass] purge handoffs error:", error);
    } else if (Array.isArray(data)) {
      result.purgedHandoffs = data.length;
    }
  } catch (error) {
    console.error("[pix-pass] purge handoffs error:", error);
  }
  return result;
}

async function refundPixPassByPaymentId(
  admin: any,
  pass: PixPassRow,
): Promise<RefundPixPassOutcome> {
  if (pass.status !== "paid" && pass.status !== "pending") {
    return { outcome: "ignored", reason: `status_${pass.status}` };
  }
  if (!pass.psp_payment_id) {
    return { outcome: "ignored", reason: "no_charge" };
  }
  const { data, error } = await admin.rpc("refund_pix_pass", {
    p_psp_payment_id: pass.psp_payment_id,
    p_psp_provider: pass.psp_provider,
  });
  if (error) {
    console.error("[pix-pass] refund error:", error);
    return { outcome: "ignored", reason: "refund_unavailable" };
  }
  const result = (data as SettleRpcResult | null)?.result;
  if (result === "applied") return { outcome: "refunded" };
  if (result === "duplicate") return { outcome: "duplicate" };
  return { outcome: "ignored", reason: result ?? "refund_unavailable" };
}

/**
 * Estorno: confirma `refunded` na API do PSP e marca o passe `refunded`
 * (RPC `refund_pix_pass`, idempotente). Webhook de estorno é gatilho como
 * qualquer outro — sem a confirmação na API, nada é revogado.
 * O acesso cai em no máximo 2 h pela fatia do Session-Timeout (trava 4).
 */
export async function verifyAndRefundPixPass(
  admin: any,
  pass: PixPassRow,
  options?: { verifyTimeoutMs?: number },
): Promise<RefundPixPassOutcome> {
  if (pass.status !== "paid" && pass.status !== "pending") {
    return { outcome: "ignored", reason: `status_${pass.status}` };
  }
  if (!pass.psp_payment_id) {
    return { outcome: "ignored", reason: "no_charge" };
  }

  const claimed = await claimPixPassSync(admin, pass.txid);
  if (!claimed) {
    // Mesmo re-ler do settle: retentativa que chega com o claim preso
    // por outra entrega e o passe já estornado é duplicata, não erro.
    const fresh = await findPixPassByTxid(admin, pass.txid);
    if (fresh?.status === "refunded") return { outcome: "duplicate" };
    if (fresh && fresh.status !== "paid" && fresh.status !== "pending") {
      return { outcome: "ignored", reason: `status_${fresh.status}` };
    }
    return { outcome: "not_verified", reason: "claim_lost" };
  }

  const credentials = await loadPspAccessToken(admin, pass);
  if (!credentials) {
    return { outcome: "not_verified", reason: "config_unavailable" };
  }

  let check: PixPaymentCheck;
  try {
    const adapter = getPixPspAdapter(credentials.adapterProvider);
    const verifyPromise = adapter.verifyPayment({
      accessToken: credentials.accessToken,
      pspPaymentId: pass.psp_payment_id,
    });
    // Mesmo teto do settle: o webhook passa verifyTimeoutMs (5 s) para
    // responder ao PSP em menos de 10 s; sem ele, a consulta lenta do
    // adapter (30 s) segurava a resposta e o PSP reenviava o evento.
    check = options?.verifyTimeoutMs
      ? await Promise.race([
          verifyPromise,
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error("pix_verify_timeout")), options.verifyTimeoutMs),
          ),
        ])
      : await verifyPromise;
  } catch (error) {
    if (error instanceof Error && error.message === "pix_verify_timeout") {
      return { outcome: "not_verified", reason: "psp_timeout" };
    }
    console.error("[pix-pass] PSP refund verify error:", error);
    return { outcome: "not_verified", reason: "psp_unavailable" };
  }

  if (check.status !== "refunded") {
    return { outcome: "not_verified", reason: "not_refunded" };
  }
  if (!checkPixKeyMatches(check, credentials.pixKey)) {
    console.error(
      `[pix-pass] PSP refund pix_key mismatch txid=${pass.txid} psp_payment_id=${pass.psp_payment_id}`,
    );
    return { outcome: "not_verified", reason: "pix_key_mismatch" };
  }
  return refundPixPassByPaymentId(admin, pass);
}

// ---------------------------------------------------------------------------
// Processamento da entrega de webhook (migração do webhook)
// ---------------------------------------------------------------------------

/** Resultado do processamento de uma entrega, no vocabulário da tabela
 * `wifi_pix_webhook_events.processing_result`. */
export type PixWebhookProcessingResult = "applied" | "duplicate" | "ignored" | "error";

/**
 * Migração do webhook — gatilho + consulta ao PSP + baixa/settle.
 *
 * O evento do PSP é SÓ o gatilho: ele localiza o passe (pelo id da
 * cobrança no PSP, com fallback pelo txid) e a prova vem da API oficial
 * do PSP (`verifyAndSettlePixPass` / `verifyAndRefundPixPass`, com claim
 * atômico de 30 s e baixa idempotente via `settle_pix_pass`). Um payload
 * forjado — ou um evento que o PSP não confirma — nunca baixa nada.
 *
 * - Idempotência: o mesmo txid entregue duas vezes só baixa uma vez. A
 *   segunda entrega vira `duplicate`: ou a RPC devolve `duplicate`, ou
 *   o passe já está `paid`/`refunded` quando a entrega é processada, ou
 *   o claim perdido re-lê o passe já baixado.
 * - Resposta rápida: a consulta ao PSP tem teto de
 *   `PIX_WEBHOOK_VERIFY_TIMEOUT_MS` (5 s) — a rota responde ao PSP em
 *   menos de 10 s no pior caso. PSP lento vira `error` no log e o
 *   pg_cron de 1 min confirma a venda depois (fallback intacto).
 * - EFI segue fora: a rota rejeita `efi` com 400 antes de chegar aqui.
 */
export async function processPixWebhookEvent(
  admin: any,
  provider: PixPspProvider,
  event: NormalizedPixEvent,
  options?: { verifyTimeoutMs?: number },
): Promise<PixWebhookProcessingResult> {
  const verifyTimeoutMs = options?.verifyTimeoutMs ?? PIX_WEBHOOK_VERIFY_TIMEOUT_MS;
  const pass =
    (await findPixPassByPspPaymentId(admin, provider, event.pspPaymentId)) ??
    (event.txid ? await findPixPassByTxid(admin, event.txid) : null);
  if (!pass) return "ignored";

  if (event.status === "refunded") {
    const refunded = await verifyAndRefundPixPass(admin, pass, { verifyTimeoutMs });
    if (refunded.outcome === "refunded") return "applied";
    if (refunded.outcome === "duplicate") return "duplicate";
    if (refunded.outcome === "ignored" && refunded.reason === "status_refunded") {
      return "duplicate";
    }
    if (
      refunded.outcome === "not_verified" &&
      (refunded.reason === "psp_unavailable" ||
        refunded.reason === "config_unavailable" ||
        refunded.reason === "psp_timeout")
    ) {
      return "error";
    }
    return "ignored";
  }

  const settled = await verifyAndSettlePixPass(admin, pass, {
    source: "webhook",
    verifyTimeoutMs,
  });
  if (settled.outcome === "applied" || settled.outcome === "refunded") return "applied";
  if (settled.outcome === "duplicate") return "duplicate";
  if (
    settled.outcome === "ignored" &&
    (settled.reason === "status_paid" || settled.reason === "status_refunded")
  ) {
    return "duplicate";
  }
  if (
    settled.outcome === "not_verified" &&
    (settled.reason === "psp_unavailable" ||
      settled.reason === "config_unavailable" ||
      settled.reason === "psp_timeout")
  ) {
    return "error";
  }
  return "ignored";
}

// ---------------------------------------------------------------------------
// Log de entregas de webhook (wifi_pix_webhook_events — auditoria, não fila)
// ---------------------------------------------------------------------------

export async function logPixWebhookEvent(
  admin: any,
  input: {
    provider: string;
    branchId: string | null;
    eventType: string;
    pspPaymentId: string | null;
    txid: string | null;
    payload: unknown;
    signatureValid: boolean | null;
  },
): Promise<string | null> {
  try {
    const { data, error } = await admin
      .from("wifi_pix_webhook_events")
      .insert({
        psp_provider: input.provider,
        branch_id: input.branchId,
        event_type: input.eventType,
        psp_payment_id: input.pspPaymentId,
        txid: input.txid,
        payload: input.payload ?? null,
        signature_valid: input.signatureValid,
      })
      .select("id")
      .single();
    if (error || !data) {
      console.error("[pix-pass] webhook log error:", error);
      return null;
    }
    return (data as { id: string }).id;
  } catch (error) {
    console.error("[pix-pass] webhook log error:", error);
    return null;
  }
}

export async function updatePixWebhookEventResult(
  admin: any,
  eventId: string | null,
  processingResult: "applied" | "duplicate" | "ignored" | "error",
): Promise<void> {
  if (!eventId) return;
  try {
    await admin
      .from("wifi_pix_webhook_events")
      .update({
        processed_at: new Date().toISOString(),
        processing_result: processingResult,
      })
      .eq("id", eventId);
  } catch (error) {
    console.error("[pix-pass] webhook log update error:", error);
  }
}

// ---------------------------------------------------------------------------
// Velocidade resolvida do passe (snapshot na compra — §4.2/§4.3)
// ---------------------------------------------------------------------------

const DEFAULT_PAID_DOWNLOAD_KBPS = 10_000;
const DEFAULT_PAID_UPLOAD_KBPS = 3_000;

/**
 * Velocidade do passe: a do plano, ou a da filial quando em branco
 * (`hotspot_configs` da filial, depois da empresa, depois o padrão).
 * Editar o plano depois nunca altera passes já vendidos (snapshot).
 */
export async function resolvePaidPassBandwidth(
  admin: any,
  companyId: string,
  branchId: string,
  plan: { download_kbps: number | null; upload_kbps: number | null },
): Promise<{ downloadKbps: number; uploadKbps: number }> {
  if (plan.download_kbps !== null && plan.upload_kbps !== null) {
    return { downloadKbps: plan.download_kbps, uploadKbps: plan.upload_kbps };
  }
  let fallback: { download_kbps: number | null; upload_kbps: number | null } | null = null;
  try {
    const { data: branchConfig } = await admin
      .from("hotspot_configs")
      .select("download_kbps, upload_kbps")
      .eq("company_id", companyId)
      .eq("branch_id", branchId)
      .maybeSingle();
    fallback = branchConfig ?? null;
    if (!fallback) {
      const { data: companyConfig } = await admin
        .from("hotspot_configs")
        .select("download_kbps, upload_kbps")
        .eq("company_id", companyId)
        .is("branch_id", null)
        .maybeSingle();
      fallback = companyConfig ?? null;
    }
  } catch (error) {
    console.error("[pix-pass] bandwidth fallback error:", error);
  }
  return {
    downloadKbps: plan.download_kbps ?? fallback?.download_kbps ?? DEFAULT_PAID_DOWNLOAD_KBPS,
    uploadKbps: plan.upload_kbps ?? fallback?.upload_kbps ?? DEFAULT_PAID_UPLOAD_KBPS,
  };
}
