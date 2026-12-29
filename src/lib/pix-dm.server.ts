/**
 * Caixa Extra v1 — emissor de Disconnect-Message (PR 2).
 *
 * Desenho (debate da montagem 10/12 + bancada T2):
 *
 * - O DM derruba a sessão de cortesia; a VOLTA é o portal (o T2 provou:
 *   após o ACK, a RB re-autenticou sozinha pelo handoff mt_, ~3 min
 *   depois — nenhum Access-Request com User-Name=MAC apareceu). O DM é
 *   o gatilho, não o motor.
 * - O app NÃO fala com a RB nem com a VPS diretamente: ao dar baixa num
 *   passe pago, ele grava um pedido na outbox `wifi_pix_dm_requests`
 *   (um por passe+grant) e o poller da VPS (`scripts/manos-dm-poller/`)
 *   consome os pendentes a cada 5 s, resolve o IP do túnel da RB e
 *   dispara o DM via UDP 3799. Sem porta nova, sem certificado novo.
 * - Commit antes do dispatch: o pedido só é gravado DEPOIS que a RPC
 *   `settle_pix_pass` commitou a baixa (o chamador é o
 *   `verifyAndSettlePixPass`, logo após o `applied`). Antes disso, um
 *   re-auth leria dado stale e concederia outra cortesia.
 * - Best-effort: se a VPS estiver fora, a baixa NÃO falha — o pedido
 *   fica pendente (o poller pega quando voltar) e o heartbeat cobre
 *   como última rede (fallback abaixo).
 * - Trava da sessão paga: o pedido só nasce se houver um grant de
 *   cortesia ATIVO e NÃO revogado para este passe+MAC. A sessão paga
 *   nasce com um grant `pix_paid` NOVO (outro mt_) — e a emissão dele
 *   REVOGA a cortesia (`issuePixAccessGrant`) — então, se o portal já
 *   fez o handoff pago, não há cortesia ativa e o DM nem é pedido.
 *   Somado ao "um pedido por passe+grant", o mesmo pagamento nunca
 *   derruba uma sessão paga já nascida.
 * - Alvo do DM = identificadores da sessão ATUAL: radius_username
 *   (mt_...), MAC e IP do passe. O iPhone troca o MAC privado ao
 *   esquecer a rede — nunca usar MAC guardado de sessão anterior.
 *   Acct-Session-Id NÃO existe no app (o authorize não o recebe) — o
 *   DM usa User-Name + Calling-Station-Id (+ Framed-IP quando há),
 *   a combinação que recebeu ACK na bancada.
 * - Limpeza de host NÃO faz parte desta PR: o T2 provou que o host
 *   retido NÃO bloqueia a re-autenticação pelo portal, e remover o
 *   host pelo MAC arriscaria a sessão paga (mesmo MAC). O requisito
 *   antigo do protocolo está superado pela evidência de 10/12.
 * - Fallback do heartbeat: se o pedido ficar pendente por mais de
 *   2 min (poller fora), o próximo heartbeat da RB recebe um bloco
 *   RouterOS que remove a sessão ativa pelo usuário da cortesia
 *   (`/ip hotspot active remove [find user="mt_..."]`). É seguro por
 *   construção: a sessão paga usa OUTRO mt_ (o remove é no-op quando
 *   o portal já virou); se a sessão ainda for a cortesia, ela morre
 *   e o portal re-autentica pago. Dispara 1× por pedido. A guarda
 *   dupla do debate (uptime < 3 min E taxa 2048k) NÃO é verificável
 *   aqui — o heartbeat só reporta a CONTAGEM de sessões ativas, não
 *   usuário/taxa/uptime por sessão — por isso o remove é por usuário
 *   e não por MAC.
 * - CoA: fora da v1 (decisão do debate). Polling na RB: só plano D.
 *
 * Fail-open: sem a migração aplicada, a gravação falha, o erro vai
 * para o log e a baixa segue normal — o DM é enfileirado, nunca
 * pré-requisito do pagamento.
 *
 * Este módulo NÃO importa `pix-pass.server.ts` em runtime (só o tipo
 * `PixPassRow`): `pix-pass.server.ts` importa daqui, e um ciclo
 * quebraria o bundle. A busca do grant é inline pelo mesmo motivo
 * (`pix-grant.server.ts` importa `pix-pass.server.ts`).
 */

import type { PixPassRow } from "./pix-pass.server";

/** Pedido pendente há mais de 2 min vira fallback no heartbeat. */
export const PIX_DM_FALLBACK_AFTER_MS = 40_000;
/** Pedido pendente há mais de 30 min expira (a cortesia já morreu sozinha). */
export const PIX_DM_REQUEST_TTL_MS = 30 * 60_000;
/** Tentativas do poller antes de dar o pedido como falho. */
export const PIX_DM_MAX_ATTEMPTS = 3;

export type PixDmRequestStatus =
  | "pending"
  | "processing"
  | "done"
  | "failed"
  | "fallback_sent"
  | "expired";

export type PixDmRequestRow = {
  id: string;
  pass_id: string;
  txid: string;
  grant_id: string;
  device_id: string | null;
  router_identity: string;
  radius_username: string;
  mac_address: string;
  framed_ip: string | null;
  status: PixDmRequestStatus;
  attempts: number;
  last_error: string | null;
  dm_result: string | null;
  error_cause: number | null;
  requested_at: string;
  processed_at: string | null;
  created_at: string;
  updated_at: string;
};

export type PixDmEnqueueResult =
  | { requested: true; requestId: string }
  | {
      requested: false;
      reason: "no_mac" | "no_active_grace" | "device_not_found" | "duplicate" | "dm_unavailable";
    };

/** O usuário do grant é `mt_` + base64url (24 bytes aleatórios). */
export const PIX_DM_USERNAME_RE = /^mt_[A-Za-z0-9_-]{1,64}$/;
export const PIX_DM_MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
/** txid do passe (`MT` + base): o que vai para o log do RouterOS. */
export const PIX_DM_TXID_RE = /^[A-Za-z0-9_-]{1,40}$/;

export function isValidDmUsername(value: unknown): value is string {
  return typeof value === "string" && PIX_DM_USERNAME_RE.test(value);
}

export function isValidDmMac(value: unknown): value is string {
  return typeof value === "string" && PIX_DM_MAC_RE.test(value);
}

/** Normaliza MAC para `AA:BB:CC:DD:EE:FF` (mesma regra de `hotspot-access.server.ts`). */
export function normalizeDmMac(value: string | null | undefined): string | null {
  if (!value) return null;
  const hex = value.replace(/[^a-fA-F0-9]/g, "").toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex)) return null;
  return hex.match(/.{2}/g)?.join(":") ?? null;
}

type PixGraceGrantRow = {
  id: string;
  device_id: string | null;
  username: string;
  mac_address: string | null;
  grant_kind: string | null;
  pending_checkin: { kind?: string; pass_id?: string; session_seconds?: number } | null;
  expires_at: string | null;
  revoked_at: string | null;
};

/**
 * Cortesia ativa deste passe+MAC. Inline (não usa `findActivePixGrantForPass`):
 * `pix-grant.server.ts` importa `pix-pass.server.ts`, que importa este
 * módulo — importar de lá criaria um ciclo.
 */
async function findActivePixGraceGrantForPass(
  admin: any,
  mac: string,
  passId: string,
  now: Date,
): Promise<PixGraceGrantRow | null> {
  const { data, error } = await admin
    .from("hotspot_access_grants")
    .select("id, device_id, username, mac_address, grant_kind, pending_checkin, expires_at, revoked_at")
    .eq("mac_address", mac)
    .eq("grant_kind", "pix_grace")
    .is("revoked_at", null)
    .gt("expires_at", now.toISOString());
  if (error || !Array.isArray(data)) {
    // Erro de banco não é "sem cortesia": quem chama precisa distinguir
    // para logar dm_unavailable em vez de silenciar como no_active_grace.
    throw error ?? new Error("grace lookup sem dados");
  }
  return (
    (data as PixGraceGrantRow[]).find((row) => row.pending_checkin?.pass_id === passId) ?? null
  );
}

/**
 * Enfileira o DM após a baixa. Chamar SÓ depois que a baixa commitou
 * (`verifyAndSettlePixPass` com outcome `applied`).
 *
 * - Sem cortesia ativa/não revogada para este passe+MAC → não pede
 *   (a sessão paga já nasceu pelo portal, ou nunca houve cortesia).
 * - UNIQUE (pass_id, grant_id): o segundo pedido do mesmo pagamento
 *   vira `duplicate`, nunca um segundo DM.
 * - Erro de banco (tabela sem migração, VPS fora não afeta aqui) →
 *   `dm_unavailable` com log; a baixa segue.
 */
export async function requestPixDmAfterSettle(
  admin: any,
  pass: PixPassRow,
  now: Date = new Date(),
): Promise<PixDmEnqueueResult> {
  const mac = normalizeDmMac(pass.mac_address);
  if (!mac) return { requested: false, reason: "no_mac" };

  let grant: PixGraceGrantRow | null = null;
  try {
    grant = await findActivePixGraceGrantForPass(admin, mac, pass.id, now);
  } catch (error) {
    console.error("[pix-dm] grace lookup error:", error);
    return { requested: false, reason: "dm_unavailable" };
  }
  if (!grant || !grant.device_id || !isValidDmUsername(grant.username)) {
    return { requested: false, reason: "no_active_grace" };
  }

  let device: { id: string; router_identity: string | null } | null = null;
  try {
    const { data, error } = await admin
      .from("hotspot_devices")
      .select("id, router_identity")
      .eq("id", grant.device_id)
      .maybeSingle();
    if (error) {
      console.error("[pix-dm] device lookup error:", error);
      return { requested: false, reason: "dm_unavailable" };
    }
    if (data) device = data as { id: string; router_identity: string | null };
  } catch (error) {
    console.error("[pix-dm] device lookup error:", error);
    return { requested: false, reason: "dm_unavailable" };
  }
  if (!device?.router_identity) return { requested: false, reason: "device_not_found" };

  try {
    const { data, error } = await admin
      .from("wifi_pix_dm_requests")
      .insert({
        pass_id: pass.id,
        txid: pass.txid,
        grant_id: grant.id,
        device_id: grant.device_id,
        router_identity: device.router_identity,
        radius_username: grant.username,
        mac_address: mac,
        // C2: pass.ip_address é o IP HTTP (público/NAT), não o IP da
        // sessão hotspot — enviá-lo como Framed-IP fazia a RB responder
        // NAK "sessão não encontrada". Alvo é User-Name + MAC (bancada).
        framed_ip: null,
        status: "pending",
        requested_at: now.toISOString(),
      })
      .select("id")
      .single();
    if (error) {
      // UNIQUE (pass_id, grant_id): o pedido já existe — idempotência.
      if (String((error as { code?: unknown }).code ?? "") === "23505") {
        return { requested: false, reason: "duplicate" };
      }
      console.error("[pix-dm] enqueue error:", error);
      return { requested: false, reason: "dm_unavailable" };
    }
    if (!data) return { requested: false, reason: "dm_unavailable" };
    return { requested: true, requestId: (data as { id: string }).id };
  } catch (error) {
    console.error("[pix-dm] enqueue error:", error);
    return { requested: false, reason: "dm_unavailable" };
  }
}

/**
 * Best-effort: nunca joga exceção — a baixa de um pagamento não pode
 * falhar porque o DM não foi enfileirado.
 */
export async function dispatchPixDmAfterSettle(
  admin: any,
  pass: PixPassRow,
  now: Date = new Date(),
): Promise<PixDmEnqueueResult> {
  try {
    return await requestPixDmAfterSettle(admin, pass, now);
  } catch (error) {
    console.error("[pix-dm] dispatch error:", error);
    return { requested: false, reason: "dm_unavailable" };
  }
}

// ---------------------------------------------------------------------------
// Fallback do heartbeat (última rede, `rb-command.server.ts`)
// ---------------------------------------------------------------------------

/**
 * Pedido mais antigo pendente há mais de 40 s para esta RB — candidato
 * ao fallback. Expira antes os pendentes com mais de 30 min (a cortesia
 * já morreu sozinha há muito; nada a derrubar).
 */
export async function loadStalePixDmRequestForFallback(
  db: { from(table: string): any },
  deviceId: string,
  nowMs: number = Date.now(),
): Promise<PixDmRequestRow | null> {
  try {
    await db
      .from("wifi_pix_dm_requests")
      .update({ status: "expired", updated_at: new Date(nowMs).toISOString() })
      .eq("device_id", deviceId)
      .eq("status", "pending")
      .lt("requested_at", new Date(nowMs - PIX_DM_REQUEST_TTL_MS).toISOString());
    // Lease do processing: poller que morreu no meio não prende o pedido
    // para sempre — volta a pending para o poller/fallback retentarem.
    await db
      .from("wifi_pix_dm_requests")
      .update({ status: "pending", last_error: "processing_lease_expired", updated_at: new Date(nowMs).toISOString() })
      .eq("device_id", deviceId)
      .eq("status", "processing")
      .lt("updated_at", new Date(nowMs - 5 * 60_000).toISOString());
    // C3: fallback_sent não é "executado" — sem confirmação da RB em
    // 5 min, volta a pending para nova tentativa (lease, não sucesso).
    await db
      .from("wifi_pix_dm_requests")
      .update({ status: "pending", last_error: "fallback_unconfirmed", updated_at: new Date(nowMs).toISOString() })
      .eq("device_id", deviceId)
      .eq("status", "fallback_sent")
      .lt("updated_at", new Date(nowMs - 5 * 60_000).toISOString());
  } catch (error) {
    console.error("[pix-dm] expire error:", error);
  }
  const { data, error } = await db
    .from("wifi_pix_dm_requests")
    .select(
      "id, pass_id, txid, grant_id, device_id, router_identity, radius_username, mac_address, framed_ip, status, attempts, last_error, dm_result, error_cause, requested_at, processed_at, created_at, updated_at",
    )
    .eq("device_id", deviceId)
    .eq("status", "pending")
    .lt("requested_at", new Date(nowMs - PIX_DM_FALLBACK_AFTER_MS).toISOString())
    .order("requested_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  return data as PixDmRequestRow;
}

/** Marca o pedido como fallback enviado — 1× por pedido (só se ainda pending). */
export async function markPixDmRequestFallbackSent(
  db: { from(table: string): any },
  requestId: string,
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from("wifi_pix_dm_requests")
      .update({ status: "fallback_sent", updated_at: new Date().toISOString() })
      .eq("id", requestId)
      .eq("status", "pending")
      .select("id")
      .maybeSingle();
    if (error || !data) return false;
    return true;
  } catch (error) {
    console.error("[pix-dm] fallback mark error:", error);
    return false;
  }
}

/**
 * Bloco RouterOS do fallback: remove a sessão ativa pelo usuário da
 * cortesia. Sem sessão com esse usuário, o `find` volta vazio e o
 * `remove` não faz nada — é seguro rodar mesmo quando o portal já
 * virou para o pago (outro mt_) ou a sessão já morreu sozinha.
 * Devolve null se o usuário não for um `mt_` válido (nunca interpolar
 * texto arbitrário num script RouterOS).
 */
export function buildPixDmFallbackScript(
  request: Pick<PixDmRequestRow, "radius_username" | "txid">,
): string | null {
  if (!isValidDmUsername(request.radius_username)) return null;
  const user = request.radius_username;
  const label = PIX_DM_TXID_RE.test(request.txid) ? request.txid : "DM";
  return (
    `# Manos Tech PR2 — DM sem confirmacao da VPS: remove a sessao de cortesia para a RB re-autenticar ja no plano pago.\n` +
    `:do { /ip hotspot active remove [find user="${user}"] } on-error={}\n` +
    `:log info "Manos Tech: fallback DM ${label} — sessao ${user} removida"\n`
  );
}
