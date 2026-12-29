import { grantMatchesAssignment } from "./rb-inventory";
import {
  applyHotspotUnitFilter,
  resolveBillingUnit,
} from "./billing-unit";
import { createHmac, randomBytes } from "node:crypto";
import { registerLead, resolvePortalTarget } from "@/lib/portal.server";
import {
  decidePixRadiusReply,
  findPixPassById,
  getBranchPixMode,
  getPortalPixMode,
  toPixRadiusPassState,
  type PixGrantKind,
} from "@/lib/pix-radius.server";

const CREDENTIAL_TTL_MS = 10 * 60 * 1000;
const USERNAME_PREFIX = "mt_";
const PORTAL_CONTEXT_COOKIE = "manos_hotspot_context";

// Safe guest-network defaults. A configured policy has priority; these values
// ensure a new MikroTik unit never creates an unlimited visitor session.
const DEFAULT_SESSION_TIMEOUT_SECONDS = 10 * 60;
const DEFAULT_IDLE_TIMEOUT_SECONDS = 2 * 60;
const DEFAULT_DOWNLOAD_KBPS = 10_000;
const DEFAULT_UPLOAD_KBPS = 3_000;

export type HotspotLogin = {
  loginUrl: string;
  username: string;
  password: string;
  destination: string | null;
};

type PendingHotspotCheckin = {
  slug: string;
  fullName: string;
  email: string;
  countryCode: string;
  phone: string;
  city: string;
  consent: boolean;
  marketingConsent: boolean;
  ageGroup?: "adult" | "minor";
  guardianName?: string;
  guardianConsent?: boolean;
  consentSource: "wifi_portal";
  consentIp?: string;
  portalSlug: string;
  deviceType?: string;
  userAgent?: string;
  mac?: string;
  ip?: string;
  apMac?: string;
};

export type HotspotPortalContext = {
  slug: string;
  mac?: string;
  ip?: string;
  apMac?: string;
  loginOnly?: string;
  origin?: string;
  expiresAt: number;
};

type AdminClient = Awaited<typeof import("@/integrations/supabase/client.server")>["supabaseAdmin"];

export function normalizeMacAddress(value: string | undefined) {
  if (!value) return null;
  const hex = value.replace(/[^a-fA-F0-9]/g, "").toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex)) return null;
  return hex.match(/.{2}/g)?.join(":") ?? null;
}

/** Only an on-site private address can be the target of the browser login form. */
export function safeHotspotLoginUrl(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    const configuredSecureHost = process.env["HOTSPOT_LOGIN_HOST"]?.trim().toLowerCase();
    const isConfiguredSecureHost =
      url.protocol === "https:" &&
      Boolean(configuredSecureHost) &&
      url.hostname.toLowerCase() === configuredSecureHost;
    if (url.protocol !== "http:" && !isConfiguredSecureHost) return null;
    const host = url.hostname;
    const isPrivateV4 =
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    return (isPrivateV4 || isConfiguredSecureHost) && url.pathname === "/login" ? url.toString() : null;
  } catch {
    return null;
  }
}

function credentialSecret() {
  const secret = process.env["HOTSPOT_CREDENTIAL_SECRET"];
  if (!secret || secret.length < 32) {
    throw new Error("A liberação do Wi-Fi ainda não está configurada.");
  }
  return secret;
}

function contextSignature(payload: string) {
  return createHmac("sha256", credentialSecret()).update(payload).digest("base64url");
}

/** Keeps MikroTik macros out of the visible portal URL and browser history. */
export function createHotspotPortalContext(context: Omit<HotspotPortalContext, "expiresAt">) {
  const payload = Buffer.from(
    JSON.stringify({ ...context, expiresAt: Date.now() + CREDENTIAL_TTL_MS }),
    "utf8",
  ).toString("base64url");
  return `${payload}.${contextSignature(payload)}`;
}

export function readHotspotPortalContext(cookieHeader: string | null, expectedSlug: string) {
  const raw = cookieHeader
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${PORTAL_CONTEXT_COOKIE}=`))
    ?.slice(PORTAL_CONTEXT_COOKIE.length + 1);
  if (!raw) return null;
  const [payload, signature, ...rest] = raw.split(".");
  if (!payload || !signature || rest.length > 0) return null;
  const expected = contextSignature(payload);
  if (signature.length !== expected.length || signature !== expected) return null;
  try {
    const context = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as HotspotPortalContext;
    return context.slug === expectedSlug && context.expiresAt > Date.now() ? context : null;
  } catch {
    return null;
  }
}

export function hotspotPortalContextCookie(value: string, slug: string) {
  // Server functions are invoked on an internal application route, not under
  // /portal. Scope to the first-party site so the signed context is available
  // to that server call while remaining HttpOnly and HTTPS-only.
  return `${PORTAL_CONTEXT_COOKIE}=${value}; Max-Age=${CREDENTIAL_TTL_MS / 1000}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

function passwordFor(username: string) {
  return createHmac("sha256", credentialSecret()).update(username).digest("base64url");
}

/** Senha HMAC do grant (a mesma derivação do fluxo gratuito). */
export function hotspotPasswordForUsername(username: string) {
  return passwordFor(username);
}

export async function issueHotspotAccessGrant(
  admin: AdminClient,
  input: {
    deviceId: string;
    assignmentVersion: number;
    companyId: string;
    portalTargetId: string;
    portalTargetKind: "company" | "branch" | "event";
    mac: string;
    loginUrl: string;
    destination?: string | null;
    pendingCheckin: PendingHotspotCheckin;
  },
): Promise<HotspotLogin> {
  const mac = normalizeMacAddress(input.mac);
  if (!mac) throw new Error("Não foi possível identificar o dispositivo no HotSpot.");

  const { data: device, error: deviceError } = await (admin as any).from("hotspot_devices").select("*").eq("id", input.deviceId).maybeSingle();
  if (deviceError || !device || !grantMatchesAssignment(device, {
    device_id: input.deviceId, assignment_version: input.assignmentVersion, company_id: input.companyId,
    portal_target_id: input.portalTargetId, portal_target_kind: input.portalTargetKind,
  })) throw new Error("O vínculo da RB mudou ou não está liberado. Reconecte à rede.");
  const username = `${USERNAME_PREFIX}${randomBytes(24).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + CREDENTIAL_TTL_MS).toISOString();
  const { error } = await (admin as any).from("hotspot_access_grants").insert({
    device_id: input.deviceId,
    assignment_version: input.assignmentVersion,
    company_id: input.companyId,
    portal_target_id: input.portalTargetId,
    portal_target_kind: input.portalTargetKind,
    username,
    mac_address: mac,
    expires_at: expiresAt,
    pending_checkin: input.pendingCheckin,
  });
  if (error) {
    console.error("[issueHotspotAccessGrant]", error);
    throw new Error("Não foi possível preparar o acesso ao Wi-Fi.");
  }

  return {
    loginUrl: input.loginUrl,
    username,
    password: passwordFor(username),
    destination: input.destination ?? null,
  };
}

// ---------------------------------------------------------------------------
// Caixa Extra v1 — grants de cortesia e passe pago (PR 3, §4.5)
// ---------------------------------------------------------------------------

/** Marcador do grant pago/cortesia em `pending_checkin` (JSON, §4.5). */
export type PixGrantMarker = {
  kind: "pix_grace" | "pix_paid";
  pass_id: string;
  /** Segundos da cortesia (300, ou 120 em backoff) — só para pix_grace. */
  session_seconds?: number;
};

/**
 * Emite um grant de cortesia (`pix_grace`) ou de passe pago (`pix_paid`).
 * Igual ao grant de lead, mas sem check-in de lead: o comprador nunca vira
 * lead, nunca consome cota gratuita (D11) e nunca dispara régua.
 *
 * O grant usa o mesmo TTL de credencial de 10 min do fluxo gratuito (o
 * CHECK da tabela limita expires_at a created_at + 15 min) e é reemitido
 * a cada login/renovação — a sessão continua até o Session-Timeout
 * fatiado em 2 h, que o RADIUS devolve a partir do passe.
 * Grants anteriores do mesmo passe são revogados na emissão (um passe
 * tem um grant ativo por vez; a sessão da RB não morre com a revogação —
 * ela vive até o Session-Timeout).
 */
export async function issuePixAccessGrant(
  admin: AdminClient,
  input: {
    deviceId: string;
    assignmentVersion: number;
    companyId: string;
    portalTargetId: string;
    portalTargetKind: "company" | "branch" | "event";
    mac: string;
    loginUrl: string;
    grantKind: "pix_grace" | "pix_paid";
    passId: string;
    graceSessionSeconds?: number;
  },
): Promise<HotspotLogin> {
  const mac = normalizeMacAddress(input.mac);
  if (!mac) throw new Error("Não foi possível identificar o dispositivo no HotSpot.");

  const { data: device, error: deviceError } = await (admin as any).from("hotspot_devices").select("*").eq("id", input.deviceId).maybeSingle();
  // RB sem filial vinculada: o grant pago é da EMPRESA. A trigger
  // guard_hotspot_grant_assignment e o validate_hotspot_assignment exigem
  // alvo "company" quando branch_id é NULL — aceitar o alvo "branch" no JS
  // não basta: o INSERT morre no banco com P0001 ("A RB não está liberada
  // para este destino"). Só reescreve quando o passe é da filial sede
  // (a unidade de cobrança resolve a sede — `billing-unit.ts`);
  // um passe de outra filial segue negado. O authorizePixGrant resolve a
  // sede para o modo e a política.
  let effectiveTarget = {
    portal_target_id: input.portalTargetId,
    portal_target_kind: input.portalTargetKind,
  };
  if (device && !device.branch_id && input.portalTargetKind === "branch") {
    const unit = await resolveBillingUnit(admin, { companyId: device.company_id });
    if (unit && input.portalTargetId === unit.branchId) {
      effectiveTarget = {
        portal_target_id: device.company_id,
        portal_target_kind: "company" as const,
      };
    }
  }
  if (deviceError || !device || !grantMatchesAssignment(device, {
    device_id: input.deviceId, assignment_version: input.assignmentVersion, company_id: input.companyId,
    portal_target_id: effectiveTarget.portal_target_id, portal_target_kind: effectiveTarget.portal_target_kind,
  })) throw new Error("O vínculo da RB mudou ou não está liberado. Reconecte à rede.");
  const safeLoginUrl = safeHotspotLoginUrl(input.loginUrl);
  if (!safeLoginUrl) throw new Error("Não foi possível confirmar o endereço local do HotSpot.");

  // Revoga grants anteriores do mesmo passe (cortesia e pago).
  try {
    const { data: previous } = await (admin as any)
      .from("hotspot_access_grants")
      .select("id, pending_checkin")
      .eq("mac_address", mac)
      .in("grant_kind", ["pix_grace", "pix_paid"])
      .is("revoked_at", null);
    const ids = Array.isArray(previous)
      ? (previous as Array<{ id: string; pending_checkin: PixGrantMarker | null }>)
          .filter((row) => row.pending_checkin?.pass_id === input.passId)
          .map((row) => row.id)
      : [];
    if (ids.length > 0) {
      await (admin as any)
        .from("hotspot_access_grants")
        .update({ revoked_at: new Date().toISOString() })
        .in("id", ids);
    }
  } catch (error) {
    console.error("[issuePixAccessGrant] Could not revoke previous pix grants", error);
  }

  const username = `${USERNAME_PREFIX}${randomBytes(24).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + CREDENTIAL_TTL_MS).toISOString();
  const marker: PixGrantMarker = {
    kind: input.grantKind,
    pass_id: input.passId,
    ...(input.grantKind === "pix_grace" && input.graceSessionSeconds
      ? { session_seconds: input.graceSessionSeconds }
      : {}),
  };
  const { error } = await (admin as any).from("hotspot_access_grants").insert({
    device_id: input.deviceId,
    assignment_version: input.assignmentVersion,
    company_id: input.companyId,
    portal_target_id: effectiveTarget.portal_target_id,
    portal_target_kind: effectiveTarget.portal_target_kind,
    username,
    mac_address: mac,
    expires_at: expiresAt,
    grant_kind: input.grantKind,
    pending_checkin: marker,
  });
  if (error) {
    console.error("[issuePixAccessGrant]", error);
    throw new Error("Não foi possível preparar o acesso ao Wi-Fi.");
  }

  return {
    loginUrl: safeLoginUrl,
    username,
    password: passwordFor(username),
    destination: null,
  };
}

export async function authorizeHotspotAccess(
  admin: AdminClient,
  input: { username: string | null; mac: string | null; routerIdentity: string },
) {
  if (!input.username?.startsWith(USERNAME_PREFIX)) return null;
  const mac = normalizeMacAddress(input.mac ?? undefined);
  const { data, error } = await (admin as any)
    .from("hotspot_access_grants")
    .select(
      "id, device_id, assignment_version, username, mac_address, company_id, portal_target_id, portal_target_kind, grant_kind, pending_checkin, last_authenticated_at, expires_at",
    )
    .eq("username", input.username)
    .is("revoked_at", null)
    .maybeSingle();
  if (error || !data) return null;
  // C4: o TTL de credencial (10 min, teto do CHECK da tabela) não pode
  // matar a reautenticação de um passe pago de até 24 h. Grant pix_*
  // expirado segue para authorizePixGrant, que revalida o passe no banco
  // (paid + expires_at) a cada reauth — estorno/expiração negam na hora.
  // Lead expirado continua negado aqui.
  const grantExpired = !data.expires_at || Date.parse(data.expires_at) <= Date.now();
  const pixKind = data.grant_kind === "pix_grace" || data.grant_kind === "pix_paid";
  if (grantExpired && !pixKind) return null;
  const { data: device, error: deviceError } = await (admin as any).from("hotspot_devices").select("*").eq("router_identity", input.routerIdentity).maybeSingle();
  // RB sem filial vinculada: retentar com a sede quando o grant é de filial
  // (só nesse caso há query extra — o caminho gratuito segue idêntico).
  let grantMatches = !!device && grantMatchesAssignment(device, data);
  if (!grantMatches && device && !device.branch_id && data.portal_target_kind === "branch") {
    const unit = await resolveBillingUnit(admin, { companyId: device.company_id });
    grantMatches = grantMatchesAssignment(device, data, Date.now(), unit?.branchId ?? null);
  }
  if (deviceError || !device || !grantMatches) return null;
  // Some RouterOS/RADIUS setups omit Calling-Station-Id or format it
  // differently. The grant username is random, short-lived, and single-use;
  // accept a missing MAC while still rejecting a verifiable mismatch.
  if (mac && normalizeMacAddress(data.mac_address) !== mac) return null;

  // Caixa Extra v1 (PR 3, §6.2): grants de cortesia/pago NÃO passam pela
  // finalização de lead — o comprador nunca vira lead nem consome cota
  // gratuita (D11). A resposta vem do passe vinculado ao grant.
  const grantKind = (data.grant_kind as PixGrantKind | null) ?? "lead";
  if (grantKind === "pix_grace" || grantKind === "pix_paid") {
    return authorizePixGrant(admin, data, grantKind);
  }

  // Modo PAGO + grant de lead → 401: a sessão gratuita não atravessa a
  // virada para o modo pago (caso 5, §6.2). O portal pago assume. O alvo
  // pode ser filial ou empresa — a empresa usa o modo da filial sede.
  const { mode: portalPixMode } = await getPortalPixMode(admin, {
    kind: data.portal_target_kind,
    id: data.portal_target_id as string,
    companyId: data.company_id,
  });
  if (portalPixMode === "pago") return null;

  // FreeRADIUS only calls this endpoint after the grant is valid and the RB
  // has accepted the credentials. Record the pending check-in exactly once;
  // repeated RADIUS retries see last_authenticated_at and do not duplicate it.
  if (!data.last_authenticated_at && data.pending_checkin) {
    const pending = data.pending_checkin as PendingHotspotCheckin;
    const target = await resolvePortalTarget(admin, pending.slug);
    if (!target) throw new Error("O portal associado a esta liberação não está disponível.");
    // Ciclo suspenso (Bloco 2): sem check-in novo — a liberação do RADIUS
    // não vira lead nem autenticação enquanto a empresa estiver suspensa.
    if (target.kind === "suspended") {
      throw new Error("O Wi-Fi deste local está temporariamente suspenso.");
    }

    const lead = await registerLead(admin, target, {
      fullName: pending.fullName,
      email: pending.email,
      countryCode: pending.countryCode,
      phone: pending.phone,
      city: pending.city,
      consent: pending.consent,
      marketingConsent: pending.marketingConsent,
      ageGroup: pending.ageGroup,
      guardianName: pending.guardianName,
      guardianConsent: pending.guardianConsent,
      consentSource: pending.consentSource,
      consentIp: pending.consentIp,
      portalSlug: pending.portalSlug,
      ...(pending.deviceType ? { deviceType: pending.deviceType } : {}),
      ...(pending.userAgent ? { userAgent: pending.userAgent } : {}),
      ...(pending.mac ? { mac: pending.mac } : {}),
      ...(pending.ip ? { ip: pending.ip } : {}),
      ...(pending.apMac ? { apMac: pending.apMac } : {}),
    });

    const countedMac = normalizeMacAddress(data.mac_address);
    if (countedMac) {
      const { error: countError } = await (admin as any).rpc("record_hotspot_mac_checkin", {
        p_grant_id: data.id,
        p_target_id: data.portal_target_id,
        p_mac_address: countedMac,
      });
      if (countError) throw new Error("Não foi possível registrar o check-in do dispositivo.");
    }

    const { error: finalizeError } = await (admin as any)
      .from("hotspot_access_grants")
      .update({
        visitor_id: lead.visitorId,
        last_authenticated_at: new Date().toISOString(),
        pending_checkin: null,
      })
      .eq("id", data.id)
      .is("last_authenticated_at", null);
    if (finalizeError) {
      console.error("[authorizeHotspotAccess] Could not finalize grant", finalizeError);
      throw new Error("Não foi possível confirmar o cadastro após a liberação do Wi-Fi.");
    }
  }

  const configuredPolicy = await loadHotspotPolicy(
    admin,
    data.company_id as string,
    data.portal_target_id as string,
    data.portal_target_kind as "company" | "branch" | "event",
  );

  return {
    username: data.username as string,
    password: passwordFor(data.username as string),
    sessionTimeoutSeconds:
      configuredPolicy?.session_timeout_seconds ?? DEFAULT_SESSION_TIMEOUT_SECONDS,
    idleTimeoutSeconds: configuredPolicy?.idle_timeout_seconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS,
    downloadKbps: configuredPolicy?.download_kbps ?? DEFAULT_DOWNLOAD_KBPS,
    uploadKbps: configuredPolicy?.upload_kbps ?? DEFAULT_UPLOAD_KBPS,
  };
}

export type HotspotPolicy = {
  session_timeout_seconds: number | null;
  idle_timeout_seconds: number | null;
  download_kbps: number | null;
  upload_kbps: number | null;
} | null;

/**
 * Política da filial (fallback para a empresa): valores da filial têm
 * precedência; faltando, herdam da empresa. Usada pelo fluxo gratuito e
 * pelo passe pago (o idle do pago vem daqui; o tempo e a banda vêm do passe).
 */
export async function loadHotspotPolicy(
  admin: AdminClient,
  companyId: string,
  targetId: string,
  targetKind: "company" | "branch" | "event",
): Promise<HotspotPolicy> {
  const policyFields = "session_timeout_seconds, idle_timeout_seconds, download_kbps, upload_kbps";
  const companyPolicyQuery = () =>
    applyHotspotUnitFilter(
      (admin as any).from("hotspot_configs").select(policyFields),
      companyId,
      null,
    ).maybeSingle();

  if (targetKind === "branch") {
    const { data: branchPolicy, error: branchPolicyError } = await (admin as any)
      .from("hotspot_configs")
      .select(policyFields)
      .eq("company_id", companyId)
      .eq("branch_id", targetId)
      .maybeSingle();

    if (branchPolicyError) {
      console.error("[authorizeHotspotAccess] Could not load branch hotspot policy", branchPolicyError);
    }

    // Branch-specific values take precedence; missing values inherit the
    // company's policy. This also covers older branch rows without rate limits.
    const needsCompanyFallback =
      !branchPolicy ||
      branchPolicy.session_timeout_seconds == null ||
      branchPolicy.idle_timeout_seconds == null ||
      branchPolicy.download_kbps == null ||
      branchPolicy.upload_kbps == null;

    let companyPolicy = null;
    if (needsCompanyFallback) {
      const { data, error } = await companyPolicyQuery();
      if (error) {
        console.error("[authorizeHotspotAccess] Could not load company hotspot fallback", error);
      }
      companyPolicy = data;
    }

    return {
      session_timeout_seconds:
        branchPolicy?.session_timeout_seconds ?? companyPolicy?.session_timeout_seconds ?? null,
      idle_timeout_seconds:
        branchPolicy?.idle_timeout_seconds ?? companyPolicy?.idle_timeout_seconds ?? null,
      download_kbps: branchPolicy?.download_kbps ?? companyPolicy?.download_kbps ?? null,
      upload_kbps: branchPolicy?.upload_kbps ?? companyPolicy?.upload_kbps ?? null,
    };
  }

  const { data, error } = await companyPolicyQuery();
  if (error) {
    console.error("[authorizeHotspotAccess] Could not load hotspot policy", error);
  }
  return data as HotspotPolicy;
}

/**
 * Caixa Extra v1 (PR 3, §6.2): autorização de um grant de cortesia ou de
 * passe pago. A resposta vem do passe vinculado ao grant — nunca da
 * política de lead. Devolve null (401) quando não há passe válido para
 * este grant (sem passe, expirado, estornado ou fora do modo pago).
 */
async function authorizePixGrant(
  admin: AdminClient,
  grant: {
    username: string;
    company_id: string;
    portal_target_id: string;
    portal_target_kind: string;
    pending_checkin: unknown;
  },
  grantKind: "pix_grace" | "pix_paid",
) {
  // Grants pagos são de filial — ou da empresa, quando a RB não tem filial
  // vinculada (o grant é gravado com alvo "company" por exigência da trigger
  // guard_hotspot_grant_assignment). Nesse caso o modo e a política vêm da
  // filial sede, resolvida pela unidade de cobrança; qualquer outro alvo
  // é negado.
  if (grant.portal_target_kind !== "branch" && grant.portal_target_kind !== "company") return null;
  const marker = (grant.pending_checkin ?? {}) as {
    pass_id?: unknown;
    session_seconds?: unknown;
  };
  if (typeof marker.pass_id !== "string" || !marker.pass_id) return null;

  const unit = await resolveBillingUnit(admin, {
    companyId: grant.company_id,
    branchId: grant.portal_target_kind === "branch" ? grant.portal_target_id : null,
  });
  if (!unit) return null;
  const branchId = unit.branchId;

  const { mode } = await getBranchPixMode(admin, unit);
  const passRow = await findPixPassById(admin, marker.pass_id);
  // M1: passe já pago é honrado fora do horário pago (decidePixRadiusReply
  // aplica a mesma regra); o modo só barra cortesia nova/pendente.
  const pass = toPixRadiusPassState(passRow);
  if (!pass) return null;

  const policy = await loadHotspotPolicy(
    admin,
    grant.company_id,
    branchId,
    "branch",
  );
  const reply = decidePixRadiusReply({
    mode,
    grantKind,
    pass,
    graceSessionSeconds:
      typeof marker.session_seconds === "number" ? marker.session_seconds : null,
    branchIdleTimeoutSeconds: policy?.idle_timeout_seconds ?? null,
    branchDownloadKbps: policy?.download_kbps ?? null,
    branchUploadKbps: policy?.upload_kbps ?? null,
  });
  if (!reply) return null;

  return {
    username: grant.username,
    password: passwordFor(grant.username),
    sessionTimeoutSeconds: reply.sessionTimeoutSeconds,
    idleTimeoutSeconds: reply.idleTimeoutSeconds,
    downloadKbps: reply.downloadKbps,
    uploadKbps: reply.uploadKbps,
  };
}
