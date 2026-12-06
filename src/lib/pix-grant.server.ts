/**
 * Caixa Extra v1 — cortesia, liberação do passe pago e resgate (PR 3).
 *
 * Base: ARQUITETURA.md §3.2 (cortesia), §5.1 (grant-grace/redeem),
 * §8.4 (anti-abuso, duas camadas) e §14 travas 1, 3 e 5.
 *
 * - Cortesia: só no clique de "Copiar código PIX". 1 ativa por vez
 *   (retomada na recompra, mesmo de outro passe); máx. 3 não pagas/1h
 *   por MAC; circuit breaker por filial (padrão
 *   25/h) com backoff 5 → 2 min acima do limiar (padrão 5 não pagas em
 *   10 min). A cortesia é um grant `pix_grace` (Session-Timeout 180/120,
 *   Idle-Timeout 60, 2M/2M) — a decisão RADIUS está em
 *   `pix-radius.server.ts`.
 * - Passe pago: `grant-paid` emite o grant `pix_paid` (TTL de credencial
 *   de 10 min, reemitido a cada login; a sessão é fatiada em 2 h).
 * - Resgate: código de 8 caracteres Base32, busca SEMPRE filtrada por
 *   branch_id + paid + não expirado; transfere o passe para o MAC novo
 *   e revoga imediatamente os grants do MAC antigo. Rate-limit por MAC
 *   (5/10 min) + por filial (30 falhas/10 min → bloqueio de 15 min).
 *
 * O comprador NUNCA vira lead: nenhum caminho aqui toca `leads`,
 * `visitors` ou `record_hotspot_mac_checkin` (D11).
 *
 * Erros ao visitante: SEMPRE linguagem leiga, em pt-BR.
 */

import {
  consumePixRateLimit,
  expirePixPassIfQrElapsed,
  findPixPassByTxid,
  normalizePixMac,
  PIX_PASS_LEIGO_ERRORS,
  type PixPassRow,
} from "./pix-pass.server";
import {
  PIX_GRACE_BACKOFF_SESSION_SECONDS,
  PIX_GRACE_SESSION_SECONDS,
} from "./pix-radius.server";
import {
  hotspotPasswordForUsername,
  issuePixAccessGrant,
  safeHotspotLoginUrl,
  type HotspotLogin,
} from "./hotspot-access.server";
import { normalizeRescueCode } from "./pix-portal";

export const PIX_GRACE_MAX_UNPAID_PER_MAC_1H = 3;
export const PIX_GRACE_LIMIT_WINDOW_MINUTES = 60;
export const PIX_GRACE_BRANCH_WINDOW_MINUTES = 60;
export const PIX_GRACE_BACKOFF_WINDOW_MINUTES = 10;
export const PIX_GRACE_DEFAULT_CIRCUIT_BREAKER_PER_HOUR = 25;
export const PIX_GRACE_DEFAULT_BACKOFF_THRESHOLD = 5;

export const PIX_REDEEM_BRANCH_FAILURE_LIMIT = 30;
export const PIX_REDEEM_BRANCH_FAILURE_WINDOW_SECONDS = 600;
export const PIX_REDEEM_BRANCH_BLOCK_MINUTES = 15;

export const PIX_GRANT_LEIGO_ERRORS = {
  ...PIX_PASS_LEIGO_ERRORS,
  graceUnavailableMac:
    "A cortesia não está disponível para este aparelho no momento. Você ainda pode pagar com outro celular ou usando o 4G.",
  graceUnavailableBranch:
    "Muitas cortesias nesta unidade no momento. Tente de novo em instantes — você ainda pode pagar com outro celular ou usando o 4G.",
  graceUnavailablePass: "Este código PIX não está mais disponível. Gere um novo código.",
  // Fase 2 (auditoria M20/A8): o handoff expirou (10 min) ou o portal não
  // foi aberto pelo Wi-Fi — a saída é sempre a mesma: reconectar ao Wi-Fi
  // para o portal cativo gerar um handoff fresco. A mensagem antiga
  // ("Abra o portal pela rede Wi-Fi") mentia: o cliente JÁ estava nela.
  noHandoff: "Sua sessão do portal expirou — desligue e ligue o Wi-Fi e abra o portal de novo.",
  redeemInvalidCode: "Código inválido. São 8 letras e números — confira e tente de novo.",
  redeemNotFound:
    "Não encontrei um acesso pago com este código nesta unidade. Confira o código e tente de novo.",
  redeemBlockedBranch:
    "Muitas tentativas nesta unidade. Aguarde 15 minutos e tente de novo.",
  redeemWrongDevice:
    "Este pagamento está vinculado a outro aparelho. Use o código de resgate para transferir o acesso.",
  redeemCodeUsed:
    "Este código já foi usado para liberar um aparelho. Peça um novo código no local.",
} as const;

// ---------------------------------------------------------------------------
// Handoff do portal (hotspot_portal_handoffs) — mesma fonte do fluxo grátis
// ---------------------------------------------------------------------------

export type PixHandoffRow = {
  id: string;
  slug: string;
  device_id: string | null;
  assignment_version: number | null;
  mac_address: string | null;
  ip_address: string | null;
  login_only_url: string | null;
  expires_at: string | null;
};

export async function loadPixHandoff(
  admin: any,
  handoffId: string | null | undefined,
): Promise<PixHandoffRow | null> {
  if (!handoffId) return null;
  const { data, error } = await admin
    .from("hotspot_portal_handoffs")
    .select("id, slug, device_id, assignment_version, mac_address, ip_address, login_only_url, expires_at")
    .eq("id", handoffId)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as PixHandoffRow;
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) return null;
  return row;
}

/** O MAC do handoff (vindo da RB) vence o MAC informado pelo cliente. */
export function resolvePixHandoffMac(
  handoff: PixHandoffRow | null,
  fallbackMac: string | null,
): string | null {
  return normalizePixMac(handoff?.mac_address ?? undefined) ?? fallbackMac;
}

/**
 * Fase 2 (auditoria A8) — valida o handoff ANTES de gerar a cobrança no
 * `create`: o cliente lento (> 10 min escolhendo o plano) gerava o QR
 * normalmente e a cortesia falhava sempre depois. Sem handoff enviado,
 * segue como antes (o fluxo sem portal cativo não tem handoff — os
 * grants continuam exigindo um válido depois); com handoff expirado ou
 * desconhecido, bloqueia a cobrança com a mensagem da sessão expirada.
 */
export async function validatePixCreateHandoff(
  admin: any,
  handoffId?: string | null,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!handoffId) return { ok: true };
  const handoff = await loadPixHandoff(admin, handoffId);
  if (!handoff) {
    return { ok: false, message: PIX_PASS_LEIGO_ERRORS.handoffExpired };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Contagens anti-abuso (§8.4) — janelas filtradas no JS sobre as linhas do
// MAC/filial (volumes pequenos: 1 MAC, 1 filial por janela curta).
// ---------------------------------------------------------------------------

export async function countUnpaidGracesForMac(
  admin: any,
  mac: string,
  sinceIso: string,
): Promise<number> {
  const { data, error } = await admin
    .from("wifi_paid_passes")
    .select("id, status, grace_granted_at")
    .eq("mac_address", mac)
    .gte("grace_granted_at", sinceIso);
  if (error || !Array.isArray(data)) return 0;
  return data.filter(
    (row: any) =>
      row.grace_granted_at && row.status !== "paid" && row.status !== "refunded",
  ).length;
}

export async function countRecentGracesForBranch(
  admin: any,
  branchId: string,
  sinceIso: string,
): Promise<{ total: number; unpaid: number }> {
  const { data, error } = await admin
    .from("wifi_paid_passes")
    .select("id, status, grace_granted_at")
    .eq("branch_id", branchId)
    .gte("grace_granted_at", sinceIso);
  if (error || !Array.isArray(data)) return { total: 0, unpaid: 0 };
  const rows = (data as Array<any>).filter((row) => row.grace_granted_at);
  return {
    total: rows.length,
    unpaid: rows.filter((row) => row.status !== "paid" && row.status !== "refunded").length,
  };
}

/** Backoff (trava 5): acima do limiar de não pagas, a cortesia cai p/ 2 min. */
export function decideGraceSessionSeconds(unpaidRecentInBranch: number, backoffThreshold: number): number {
  return unpaidRecentInBranch > backoffThreshold
    ? PIX_GRACE_BACKOFF_SESSION_SECONDS
    : PIX_GRACE_SESSION_SECONDS;
}

export type PixGraceConfig = {
  grace_backoff_threshold: number | null;
  grace_circuit_breaker_per_hour: number | null;
};

export async function findPixGraceConfig(
  admin: any,
  branchId: string,
): Promise<PixGraceConfig | null> {
  const { data, error } = await admin
    .from("branch_pix_configs")
    .select("grace_backoff_threshold, grace_circuit_breaker_per_hour")
    .eq("branch_id", branchId)
    .maybeSingle();
  if (error || !data) return null;
  return data as PixGraceConfig;
}

// ---------------------------------------------------------------------------
// Grants de cortesia/pago já ativos para um passe
// ---------------------------------------------------------------------------

export type PixGrantRow = {
  id: string;
  username: string;
  mac_address: string | null;
  grant_kind: string | null;
  pending_checkin: { kind?: string; pass_id?: string; session_seconds?: number } | null;
  expires_at: string | null;
  revoked_at: string | null;
};

export async function findActivePixGrantForPass(
  admin: any,
  mac: string,
  passId: string,
  grantKind: "pix_grace" | "pix_paid",
): Promise<PixGrantRow | null> {
  const { data, error } = await admin
    .from("hotspot_access_grants")
    .select("id, username, mac_address, grant_kind, pending_checkin, expires_at, revoked_at")
    .eq("mac_address", mac)
    .eq("grant_kind", grantKind)
    .is("revoked_at", null)
    .gt("expires_at", new Date().toISOString());
  if (error || !Array.isArray(data)) return null;
  return (
    (data as PixGrantRow[]).find((row) => row.pending_checkin?.pass_id === passId) ?? null
  );
}

/**
 * Cortesia ativa do MAC em QUALQUER passe (retomada na recompra): o
 * cliente desconectou e reconectou dentro da janela da cortesia e gerou
 * um novo código — devolve o grant ativo em vez de gastar uma nova
 * concessão e de bater no limite por MAC.
 */
export async function findActivePixGraceGrantForMac(
  admin: any,
  mac: string,
): Promise<PixGrantRow | null> {
  const { data, error } = await admin
    .from("hotspot_access_grants")
    .select("id, username, mac_address, grant_kind, pending_checkin, expires_at, revoked_at")
    .eq("mac_address", mac)
    .eq("grant_kind", "pix_grace")
    .is("revoked_at", null)
    .gt("expires_at", new Date().toISOString());
  if (error || !Array.isArray(data)) return null;
  const rows = [...(data as PixGrantRow[])].sort((a, b) =>
    String(a.expires_at ?? "").localeCompare(String(b.expires_at ?? "")),
  );
  return rows[rows.length - 1] ?? null;
}

/** Revoga imediatamente os grants de cortesia/pago do MAC antigo. */
export async function revokePixGrantsForPass(
  admin: any,
  mac: string,
  passId: string,
): Promise<void> {
  try {
    const { data, error } = await admin
      .from("hotspot_access_grants")
      .select("id, pending_checkin")
      .eq("mac_address", mac)
      .in("grant_kind", ["pix_grace", "pix_paid"])
      .is("revoked_at", null);
    if (error || !Array.isArray(data)) return;
    const ids = (data as Array<{ id: string; pending_checkin: any }>)
      .filter((row) => row.pending_checkin?.pass_id === passId)
      .map((row) => row.id);
    if (ids.length === 0) return;
    await admin
      .from("hotspot_access_grants")
      .update({ revoked_at: new Date().toISOString() })
      .in("id", ids);
  } catch (error) {
    console.error("[pix-grant] revoke error:", error);
  }
}

// ---------------------------------------------------------------------------
// Cortesia — POST /api/pix-pass/grant-grace
// ---------------------------------------------------------------------------

export type PixGraceOutcome =
  | {
      outcome: "granted";
      alreadyGranted: boolean;
      login: HotspotLogin;
      sessionSeconds: number;
    }
  | { outcome: "denied"; reason: string; message: string };

export async function grantPixGrace(
  admin: any,
  input: { txid: string; macAddress: string; handoffId?: string | null },
  now: Date = new Date(),
): Promise<PixGraceOutcome> {
  const mac = normalizePixMac(input.macAddress);
  if (!mac) {
    return { outcome: "denied", reason: "unknown_device", message: PIX_GRANT_LEIGO_ERRORS.unknownDevice };
  }

  let pass = await findPixPassByTxid(admin, input.txid);
  if (!pass) {
    return { outcome: "denied", reason: "pass_not_found", message: PIX_GRANT_LEIGO_ERRORS.passNotFound };
  }
  pass = await expirePixPassIfQrElapsed(admin, pass, now);
  if (pass.status !== "pending") {
    return { outcome: "denied", reason: "pass_not_pending", message: PIX_GRANT_LEIGO_ERRORS.graceUnavailablePass };
  }
  const handoff = await loadPixHandoff(admin, input.handoffId);
  const loginUrl = handoff?.login_only_url ?? null;
  if (!handoff || !handoff.device_id || !loginUrl) {
    return { outcome: "denied", reason: "no_handoff", message: PIX_GRANT_LEIGO_ERRORS.noHandoff };
  }
  const effectiveMac = resolvePixHandoffMac(handoff, mac) ?? mac;
  // Fase 1 (A3): o MAC que vale é o do handoff (da RB), não o do corpo —
  // o corpo é input do cliente. Antes, a checagem usava o MAC do corpo e
  // o grant saía para o MAC do handoff: um atacante passava o MAC da
  // vítima no corpo e o próprio no handoff e levava a cortesia. Com o
  // MAC efetivo, o grant só sai para o aparelho do handoff — e o RADIUS
  // rejeita o login de outro MAC (Calling-Station-Id ≠ grant).
  if (pass.mac_address && normalizePixMac(pass.mac_address) !== effectiveMac) {
    return { outcome: "denied", reason: "mac_mismatch", message: PIX_GRANT_LEIGO_ERRORS.graceUnavailablePass };
  }

  // 1 cortesia ativa por vez: replay idempotente (não conta de novo nem
  // cria segundo grant — o código já está na área de transferência).
  const existing = await findActivePixGrantForPass(admin, effectiveMac, pass.id, "pix_grace");
  if (existing) {
    const safeLoginUrl = safeHotspotLoginUrl(loginUrl);
    if (!safeLoginUrl) {
      return { outcome: "denied", reason: "no_login_url", message: PIX_GRANT_LEIGO_ERRORS.noHandoff };
    }
    return {
      outcome: "granted",
      alreadyGranted: true,
      login: {
        loginUrl: safeLoginUrl,
        username: existing.username,
        password: hotspotPasswordForUsername(existing.username),
        destination: null,
      },
      sessionSeconds:
        existing.pending_checkin?.session_seconds ?? PIX_GRACE_SESSION_SECONDS,
    };
  }

  // Recompra durante a cortesia: o MAC já tem uma cortesia ativa de OUTRO
  // passe (desconectou e reconectou dentro dos 3 min) — retoma ela em vez
  // de gastar uma nova concessão e de bater no limite por MAC.
  const activeForMac = await findActivePixGraceGrantForMac(admin, effectiveMac);
  if (activeForMac) {
    const safeLoginUrl = safeHotspotLoginUrl(loginUrl);
    if (!safeLoginUrl) {
      return { outcome: "denied", reason: "no_login_url", message: PIX_GRANT_LEIGO_ERRORS.noHandoff };
    }
    return {
      outcome: "granted",
      alreadyGranted: true,
      login: {
        loginUrl: safeLoginUrl,
        username: activeForMac.username,
        password: hotspotPasswordForUsername(activeForMac.username),
        destination: null,
      },
      sessionSeconds:
        activeForMac.pending_checkin?.session_seconds ?? PIX_GRACE_SESSION_SECONDS,
    };
  }

  // Camada 1: máx. 3 cortesias não pagas / 1h por MAC. Janela curta de
  // propósito: a recompra do mesmo dia não pode ficar bloqueada 24h por
  // duas tentativas sem pagar — o freio de abuso real é o circuit breaker
  // por filial + o backoff (camada 2).
  // LIMITAÇÃO CONHECIDA (auditoria Fase 3, item 18 — B7): a contagem
  // (countUnpaidGracesForMac) e a emissão (issuePixAccessGrant) são duas
  // chamadas separadas — dois cliques simultâneos podem furar o 3/1h.
  // Fechar isso exige RPC atômica (check-and-increment em transação);
  // o impacto é só cortesia extra de 3 min, sem dinheiro envolvido, por
  // isso fica fora da Fase 3 — registrado aqui para não parecer esquecido.
  const sinceGraceWindow = new Date(
    now.getTime() - PIX_GRACE_LIMIT_WINDOW_MINUTES * 60 * 1000,
  ).toISOString();
  const unpaidForMac = await countUnpaidGracesForMac(admin, effectiveMac, sinceGraceWindow);
  if (unpaidForMac >= PIX_GRACE_MAX_UNPAID_PER_MAC_1H) {
    return { outcome: "denied", reason: "grace_mac_limit", message: PIX_GRANT_LEIGO_ERRORS.graceUnavailableMac };
  }

  // Camada 2: circuit breaker por filial + backoff progressivo (trava 5).
  const graceConfig = await findPixGraceConfig(admin, pass.branch_id);
  const breakerLimit =
    graceConfig?.grace_circuit_breaker_per_hour ?? PIX_GRACE_DEFAULT_CIRCUIT_BREAKER_PER_HOUR;
  const backoffThreshold =
    graceConfig?.grace_backoff_threshold ?? PIX_GRACE_DEFAULT_BACKOFF_THRESHOLD;
  const since1h = new Date(now.getTime() - PIX_GRACE_BRANCH_WINDOW_MINUTES * 60 * 1000).toISOString();
  const branchCounts = await countRecentGracesForBranch(admin, pass.branch_id, since1h);
  if (branchCounts.total >= breakerLimit) {
    return { outcome: "denied", reason: "grace_branch_limit", message: PIX_GRANT_LEIGO_ERRORS.graceUnavailableBranch };
  }
  const since10m = new Date(now.getTime() - PIX_GRACE_BACKOFF_WINDOW_MINUTES * 60 * 1000).toISOString();
  const recentUnpaid = await countRecentGracesForBranch(admin, pass.branch_id, since10m);
  const sessionSeconds = decideGraceSessionSeconds(recentUnpaid.unpaid, backoffThreshold);

  let login: HotspotLogin;
  try {
    login = await issuePixAccessGrant(admin, {
      deviceId: handoff.device_id,
      assignmentVersion: handoff.assignment_version ?? 0,
      companyId: pass.company_id,
      portalTargetId: pass.branch_id,
      portalTargetKind: "branch",
      mac: effectiveMac,
      loginUrl,
      grantKind: "pix_grace",
      passId: pass.id,
      graceSessionSeconds: sessionSeconds,
    });
  } catch (error) {
    console.error("[pix-grant] issue grace grant error:", error);
    return { outcome: "denied", reason: "grant_failed", message: PIX_GRANT_LEIGO_ERRORS.unavailable };
  }

  try {
    await admin
      .from("wifi_paid_passes")
      .update({
        grace_granted_at: now.toISOString(),
        grace_count: (pass.grace_count ?? 0) + 1,
        updated_at: now.toISOString(),
      })
      .eq("id", pass.id);
  } catch (error) {
    console.error("[pix-grant] grace audit error:", error);
  }

  return { outcome: "granted", alreadyGranted: false, login, sessionSeconds };
}

// ---------------------------------------------------------------------------
// Passe pago — POST /api/pix-pass/grant-paid
// ---------------------------------------------------------------------------

export type PixPaidGrantOutcome =
  | {
      outcome: "granted";
      login: HotspotLogin;
      passSecondsLeft: number;
      expiresAt: string | null;
    }
  | { outcome: "denied"; reason: string; message: string };

export async function grantPixPaid(
  admin: any,
  input: { txid: string; macAddress: string; handoffId?: string | null },
  now: Date = new Date(),
): Promise<PixPaidGrantOutcome> {
  const mac = normalizePixMac(input.macAddress);
  if (!mac) {
    return { outcome: "denied", reason: "unknown_device", message: PIX_GRANT_LEIGO_ERRORS.unknownDevice };
  }

  const pass = await findPixPassByTxid(admin, input.txid);
  if (!pass) {
    return { outcome: "denied", reason: "pass_not_found", message: PIX_GRANT_LEIGO_ERRORS.passNotFound };
  }
  if (pass.status !== "paid") {
    return { outcome: "denied", reason: "pass_not_paid", message: PIX_GRANT_LEIGO_ERRORS.graceUnavailablePass };
  }
  const expiresMs = pass.expires_at ? Date.parse(pass.expires_at) : NaN;
  const passSecondsLeft = Number.isFinite(expiresMs)
    ? Math.max(0, Math.floor((expiresMs - now.getTime()) / 1000))
    : 0;
  if (passSecondsLeft <= 0) {
    return { outcome: "denied", reason: "pass_expired", message: PIX_GRANT_LEIGO_ERRORS.graceUnavailablePass };
  }
  const handoff = await loadPixHandoff(admin, input.handoffId);
  if (!handoff || !handoff.device_id || !handoff.login_only_url) {
    return { outcome: "denied", reason: "no_handoff", message: PIX_GRANT_LEIGO_ERRORS.noHandoff };
  }
  const effectiveMac = resolvePixHandoffMac(handoff, mac) ?? mac;
  // Fase 1 (A3): como na cortesia — o passe é checado contra o MAC
  // efetivo (do handoff), não contra o MAC do corpo.
  if (pass.mac_address && normalizePixMac(pass.mac_address) !== effectiveMac) {
    return { outcome: "denied", reason: "mac_mismatch", message: PIX_GRANT_LEIGO_ERRORS.redeemWrongDevice };
  }

  let login: HotspotLogin;
  try {
    login = await issuePixAccessGrant(admin, {
      deviceId: handoff.device_id,
      assignmentVersion: handoff.assignment_version ?? 0,
      companyId: pass.company_id,
      portalTargetId: pass.branch_id,
      portalTargetKind: "branch",
      mac: effectiveMac,
      loginUrl: handoff.login_only_url,
      grantKind: "pix_paid",
      passId: pass.id,
    });
  } catch (error) {
    console.error("[pix-grant] issue paid grant error:", error);
    return { outcome: "denied", reason: "grant_failed", message: PIX_GRANT_LEIGO_ERRORS.unavailable };
  }

  return { outcome: "granted", login, passSecondsLeft, expiresAt: pass.expires_at };
}

// ---------------------------------------------------------------------------
// Resgate — POST /api/pix-pass/redeem (trava 3)
// ---------------------------------------------------------------------------

export type PixRedeemOutcome =
  | {
      outcome: "redeemed";
      /** Credenciais quando há handoff (portal cativo); sem handoff, só a transferência. */
      login: HotspotLogin | null;
      passSecondsLeft: number;
      expiresAt: string | null;
      planName: string | null;
    }
  | { outcome: "denied"; reason: string; message: string };

export function pixRedeemBranchBucket(branchId: string, ip: string): string {
  return `pix_redeem_branch_failures:${branchId}:${ip}`;
}

export async function getPixRedeemBranchBlock(
  admin: any,
  branchId: string,
  ip: string,
  now: Date = new Date(),
): Promise<{ blockedUntil: string; failedAttempts: number } | null> {
  try {
    const { data, error } = await admin
      .from("wifi_pix_redeem_blocks")
      .select("branch_id, ip_address, blocked_until, failed_attempts")
      .eq("branch_id", branchId)
      .eq("ip_address", ip)
      .maybeSingle();
    if (error || !data) return null;
    if (Date.parse((data as { blocked_until: string }).blocked_until) <= now.getTime()) {
      return null;
    }
    return {
      blockedUntil: (data as { blocked_until: string }).blocked_until,
      failedAttempts: (data as { failed_attempts: number }).failed_attempts ?? 0,
    };
  } catch (error) {
    console.error("[pix-redeem] block read error:", error);
    return null;
  }
}

async function blockPixRedeemBranch(
  admin: any,
  branchId: string,
  ip: string,
  failedAttempts: number,
  now: Date = new Date(),
): Promise<void> {
  try {
    const blockedUntil = new Date(
      now.getTime() + PIX_REDEEM_BRANCH_BLOCK_MINUTES * 60 * 1000,
    ).toISOString();
    await admin.from("wifi_pix_redeem_blocks").upsert(
      {
        branch_id: branchId,
        ip_address: ip,
        blocked_until: blockedUntil,
        failed_attempts: failedAttempts,
        updated_at: now.toISOString(),
      },
      { onConflict: "branch_id,ip_address" },
    );
  } catch (error) {
    console.error("[pix-redeem] block write error:", error);
  }
}

export async function redeemPixPass(
  admin: any,
  input: {
    branchId: string;
    code: string;
    macAddress: string;
    handoffId?: string | null;
    clientIp?: string | null;
  },
  now: Date = new Date(),
): Promise<PixRedeemOutcome> {
  const code = normalizeRescueCode(input.code);
  if (!code) {
    return { outcome: "denied", reason: "invalid_code", message: PIX_GRANT_LEIGO_ERRORS.redeemInvalidCode };
  }
  const mac = normalizePixMac(input.macAddress);
  if (!mac) {
    return { outcome: "denied", reason: "unknown_device", message: PIX_GRANT_LEIGO_ERRORS.unknownDevice };
  }

  // Bloqueio por (filial + IP) — 30 falhas/10 min → 15 min sem resgate
  // PARA ESSE IP (Fase 3, item 15 — M3). Antes o bloqueio era da filial
  // inteira: 30 erros de um estranho travavam o resgate legítimo de
  // todos os clientes. Sem IP (chamada interna), cai em "unknown".
  const clientIp = input.clientIp ?? "unknown";
  const block = await getPixRedeemBranchBlock(admin, input.branchId, clientIp, now);
  if (block) {
    return { outcome: "denied", reason: "branch_blocked", message: PIX_GRANT_LEIGO_ERRORS.redeemBlockedBranch };
  }

  // 5 tentativas / 10 min por MAC.
  const macAllowed = await consumePixRateLimit(
    admin,
    `pix_pass_redeem:${mac}`,
    5,
    600,
  );
  if (!macAllowed) {
    return { outcome: "denied", reason: "too_many_attempts", message: PIX_GRANT_LEIGO_ERRORS.tooManyAttempts };
  }

  // Busca SEMPRE filtrada por filial + paid + não expirado (trava 3).
  const { data: passData, error: passError } = await admin
    .from("wifi_paid_passes")
    .select(
      "id, company_id, branch_id, plan_name, download_kbps, upload_kbps, status, mac_address, rescue_code, rescue_code_used_at, expires_at",
    )
    .eq("branch_id", input.branchId)
    .eq("rescue_code", code)
    .eq("status", "paid")
    .gt("expires_at", now.toISOString())
    .maybeSingle();
  const pass = (passError ? null : passData) as PixPassRow | null;

  if (!pass) {
    // Falha conta no balde da (filial + IP); ao estourar, bloqueia por
    // 15 min SÓ esse IP na filial (Fase 3, item 15 — M3).
    const branchAllowed = await consumePixRateLimit(
      admin,
      pixRedeemBranchBucket(input.branchId, clientIp),
      PIX_REDEEM_BRANCH_FAILURE_LIMIT,
      PIX_REDEEM_BRANCH_FAILURE_WINDOW_SECONDS,
    );
    if (!branchAllowed) {
      await blockPixRedeemBranch(admin, input.branchId, clientIp, PIX_REDEEM_BRANCH_FAILURE_LIMIT, now);
      return { outcome: "denied", reason: "branch_blocked", message: PIX_GRANT_LEIGO_ERRORS.redeemBlockedBranch };
    }
    return { outcome: "denied", reason: "not_found", message: PIX_GRANT_LEIGO_ERRORS.redeemNotFound };
  }

  // Fase 1 (A2): código de uso único — o mesmo código não transfere o
  // passe duas vezes. Quem trocou de aparelho de novo pede um código novo
  // no painel do dono (botão "gerar novo código" no relatório).
  if (pass.rescue_code_used_at) {
    return { outcome: "denied", reason: "code_already_used", message: PIX_GRANT_LEIGO_ERRORS.redeemCodeUsed };
  }

  const oldMac = normalizePixMac(pass.mac_address ?? undefined);
  const expiresMs = pass.expires_at ? Date.parse(pass.expires_at) : NaN;
  const passSecondsLeft = Number.isFinite(expiresMs)
    ? Math.max(0, Math.floor((expiresMs - now.getTime()) / 1000))
    : 0;

  // Transfere o passe para o MAC novo e revoga os grants do MAC antigo.
  const handoff = await loadPixHandoff(admin, input.handoffId);
  const effectiveMac = resolvePixHandoffMac(handoff, mac) ?? mac;
  try {
    if (oldMac && oldMac !== effectiveMac) {
      await revokePixGrantsForPass(admin, oldMac, pass.id);
    }
    await admin
      .from("wifi_paid_passes")
      .update({
        mac_address: effectiveMac,
        rescue_code_used_at: now.toISOString(),
        updated_at: now.toISOString(),
      })
      .eq("id", pass.id);
  } catch (error) {
    console.error("[pix-redeem] transfer error:", error);
    return { outcome: "denied", reason: "transfer_failed", message: PIX_GRANT_LEIGO_ERRORS.unavailable };
  }

  // Sem handoff (fora do portal cativo), a transferência já vale: o
  // visitante reconecta ao Wi-Fi e o portal libera pelo MAC novo.
  if (!handoff || !handoff.device_id || !handoff.login_only_url) {
    return {
      outcome: "redeemed",
      login: null,
      passSecondsLeft,
      expiresAt: pass.expires_at,
      planName: pass.plan_name,
    };
  }

  let login: HotspotLogin;
  try {
    login = await issuePixAccessGrant(admin, {
      deviceId: handoff.device_id,
      assignmentVersion: handoff.assignment_version ?? 0,
      companyId: pass.company_id,
      portalTargetId: pass.branch_id,
      portalTargetKind: "branch",
      mac: effectiveMac,
      loginUrl: handoff.login_only_url,
      grantKind: "pix_paid",
      passId: pass.id,
    });
  } catch (error) {
    console.error("[pix-redeem] issue grant error:", error);
    return { outcome: "denied", reason: "grant_failed", message: PIX_GRANT_LEIGO_ERRORS.unavailable };
  }

  return {
    outcome: "redeemed",
    login,
    passSecondsLeft,
    expiresAt: pass.expires_at,
    planName: pass.plan_name,
  };
}
