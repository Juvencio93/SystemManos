/**
 * Adapter UniFi — server functions do portal do visitante (Fase 1).
 *
 * O visitante do Wi-Fi UniFi cai em `/guest/s/$site?ap=&id=&t=&url=&ssid=`:
 * o AP redireciona para cá e o controller NÃO participa do cadastro — o
 * portal roda 100% no nosso domínio. Só depois do cadastro o backend chama
 * o controller (`authorize-guest`).
 *
 * Ordem do check-in (fechada com o Gemini):
 *   1. resolve o site (pelo MAC do AP, com fallback pelo nome do site);
 *   2. trava de idempotência de 30s (o portal cativo dispara 2–3 pedidos
 *      juntos — sem ela, o lead duplicaria e o authorize iria 2x);
 *   3. grava o lead (registerLead — o MESMO do portal MikroTik, com LGPD,
 *      consentimento e contagem de conexões);
 *   4. chama o controller (timeout 5s); o lead já está salvo ANTES da
 *      chamada HTTP, então se o controller cair nada se perde;
 *   5. agenda as réguas welcome_coupon/post_visit_nps (o MESMO agendamento
 *      do MikroTik, com trigger_ref = id da trava de idempotência).
 *
 * Modo de falha: se o controller não responder, o visitante vê uma tela
 * amigável ("avise a equipe ou tente em 1 minuto"), o revendedor recebe
 * um alerta no painel (1 por hora por controller) e a saúde do controller
 * fica registrada. O AP UniFi bloqueia o tráfego até o controller
 * autorizar — não existe "liberar temporário" pelo nosso lado.
 */
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";

import { getPortal } from "./portal.functions";
import { portalLeadBaseSchema } from "./portal-lead-schema";
import { registerLead, resolvePortalTarget } from "./portal.server";
import { normalizeMac } from "./rb-inventory";
import { decryptSecret } from "./crypto.server";
import {
  UnifiControllerError,
  unifiClient,
} from "./unifi-controller.server";
import type { UnifiControllerTarget } from "./unifi-controller.server";
import { scheduleAutomationForUnifiCheckin } from "./whatsapp-automation.server";
import type { supabaseAdmin } from "@/integrations/supabase/client.server";

type AdminClient = typeof supabaseAdmin;

const DEFAULT_SESSION_TIMEOUT_SECONDS = 10 * 60;

const unifiLeadInput = portalLeadBaseSchema
  .omit({ slug: true, hotspotHandoff: true })
  .extend({
    site: z.string().trim().min(1).max(120),
    clientMac: z.string().trim().min(1).max(100),
    apMac: z.string().trim().max(100).optional(),
    ssid: z.string().trim().max(120).optional(),
    originalUrl: z.string().trim().max(2000).optional(),
  })
  // O `.omit()` do zod não aceita schemas com refinements: o schema UniFi
  // deriva do base (sem refinements) e reaplica a regra do menor aqui
  // (menor de 18 anos só conecta com o responsável).
  .superRefine((data, ctx) => {
    if (data.ageGroup !== "minor") return;
    if (data.guardianName.trim().length < 3) {
      ctx.addIssue({
        code: "custom",
        path: ["guardianName"],
        message: "Informe o nome do responsável",
      });
    }
    if (data.guardianConsent !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["guardianConsent"],
        message: "O responsável precisa autorizar",
      });
    }
  });

export function validateAuthorizeUnifiGuestInput(data: unknown) {
  return unifiLeadInput.parse(data);
}

type UnifiSiteRow = {
  id: string;
  controller_id: string;
  company_id: string;
  branch_id: string | null;
  site_name: string;
  site_desc: string | null;
  ap_macs: string[];
  provisioning_status: string;
};

type UnifiControllerRow = {
  id: string;
  reseller_id: string | null;
  company_id: string | null;
  name: string;
  base_url: string;
  is_unifi_os: boolean;
  allow_self_signed: boolean;
  op_username_enc: string;
  op_password_enc: string;
};

export type UnifiGuestPortal = {
  site: {
    id: string;
    siteName: string;
    companyId: string;
    branchId: string | null;
    provisioningStatus: string;
  };
  controller: { id: string; name: string };
  // getUnifiGuestPortal só devolve o objeto quando o portal existe
  // (retorna null caso contrário), então aqui nunca é null. E nunca é a
  // variante de ciclo suspenso: ela é devolvida como `{ suspended: true }`
  // no nível de cima, antes de montar este objeto.
  portal: Exclude<NonNullable<Awaited<ReturnType<typeof getPortal>>>, { suspended: boolean }>;
  targetKind: "company" | "branch";
  targetId: string;
};

function toControllerTarget(row: UnifiControllerRow): UnifiControllerTarget {
  return {
    id: row.id,
    baseUrl: row.base_url,
    isUnifiOs: row.is_unifi_os,
    allowSelfSigned: row.allow_self_signed,
  };
}

function toControllerCreds(row: UnifiControllerRow) {
  return {
    username: decryptSecret(row.op_username_enc) as string,
    password: decryptSecret(row.op_password_enc) as string,
  };
}

/**
 * Resolve o site UniFi: primeiro pelo MAC do AP (o AP já está adotado no
 * site certo); se o MAC não estiver em nenhum site, usa o nome do site
 * que veio na URL (`/guest/s/$site`).
 */
export async function resolveUnifiSite(
  admin: AdminClient,
  input: { siteName: string; apMac: string | null },
): Promise<{ site: UnifiSiteRow; controller: UnifiControllerRow } | null> {
  let site: UnifiSiteRow | null = null;
  const normalizedAp = input.apMac ? normalizeMac(input.apMac) : null;
  if (normalizedAp) {
    const { data } = await (admin as any)
      .from("unifi_sites")
      .select("id, controller_id, company_id, branch_id, site_name, site_desc, ap_macs, provisioning_status")
      .contains("ap_macs", [normalizedAp])
      .limit(1)
      .maybeSingle();
    site = (data as UnifiSiteRow | null) ?? null;
  }
  if (!site) {
    const { data } = await (admin as any)
      .from("unifi_sites")
      .select("id, controller_id, company_id, branch_id, site_name, site_desc, ap_macs, provisioning_status")
      .eq("site_name", input.siteName)
      .limit(1)
      .maybeSingle();
    site = (data as UnifiSiteRow | null) ?? null;
  }
  if (!site) return null;
  const { data: controller } = await (admin as any)
    .from("unifi_controllers")
    .select("id, reseller_id, company_id, name, base_url, is_unifi_os, allow_self_signed, op_username_enc, op_password_enc")
    .eq("id", site.controller_id)
    .maybeSingle();
  if (!controller) return null;
  return { site, controller: controller as UnifiControllerRow };
}

/** Dados do portal do visitante UniFi (loader da rota /guest/s/$site). */
export const getUnifiGuestPortal = createServerFn({ method: "GET" })
  .validator((data: unknown) =>
    z.object({ site: z.string().trim().min(1).max(120), apMac: z.string().trim().max(100).optional() }).parse(data),
  )
  .handler(async ({ data }): Promise<UnifiGuestPortal | { suspended: true; companyName: string } | null> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const resolved = await resolveUnifiSite(supabaseAdmin, {
      siteName: data.site,
      apMac: data.apMac ?? null,
    });
    if (!resolved) return null;
    const { site, controller } = resolved;

    // Slug do portal: filial tem slug próprio; matriz usa o da empresa.
    let slug: string | null = null;
    let targetKind: "company" | "branch" = "company";
    let targetId = site.company_id;
    if (site.branch_id) {
      const { data: branch } = await supabaseAdmin
        .from("branches")
        .select("portal_slug")
        .eq("id", site.branch_id)
        .maybeSingle();
      slug = (branch as { portal_slug?: string | null } | null)?.portal_slug ?? null;
      if (slug) {
        targetKind = "branch";
        targetId = site.branch_id;
      }
    }
    if (!slug) {
      const { data: company } = await supabaseAdmin
        .from("companies")
        .select("portal_slug")
        .eq("id", site.company_id)
        .maybeSingle();
      slug = (company as { portal_slug?: string | null } | null)?.portal_slug ?? null;
    }
    if (!slug) return null;
    const target = await resolvePortalTarget(supabaseAdmin, slug);
    if (!target) return null;
    // Ciclo suspenso (Bloco 2): a rota mostra a tela de suspensão em vez
    // do formulário — sem check-in novo e sem erro técnico.
    if (target.kind === "suspended") {
      return { suspended: true as const, companyName: target.companyName };
    }
    const portal = await getPortal({ data: { slug } });
    if (!portal) return null;
    if ("suspended" in portal && portal.suspended) {
      return { suspended: true as const, companyName: portal.companyName };
    }
    return {
      site: {
        id: site.id,
        siteName: site.site_name,
        companyId: site.company_id,
        branchId: site.branch_id,
        provisioningStatus: site.provisioning_status,
      },
      controller: { id: controller.id, name: controller.name },
      portal,
      targetKind,
      targetId,
    };
  });

export type UnifiCheckinClaim =
  | { state: "claimed"; id: string }
  | { state: "authorized"; id: string }
  | { state: "in_progress"; id: string };

/**
 * Trava de idempotência de 30s por (empresa, MAC do visitante). O segundo
 * pedido simultâneo do portal cativo falha no insert (índice único
 * parcial de `in_progress`) e lê a linha existente em vez de duplicar.
 */
export async function claimUnifiCheckin(
  admin: AdminClient,
  input: { companyId: string; clientMac: string },
): Promise<UnifiCheckinClaim> {
  const nowIso = new Date().toISOString();
  const { data: existing } = await (admin as any)
    .from("unifi_checkin_idempotency")
    .select("id, status, expires_at")
    .eq("company_id", input.companyId)
    .eq("client_mac", input.clientMac)
    .gt("expires_at", nowIso)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (existing) {
    if (existing.status === "authorized") return { state: "authorized", id: existing.id as string };
    if (existing.status === "in_progress") return { state: "in_progress", id: existing.id as string };
  }
  // Limpa travas vencidas da mesma chave para não acumular linhas mortas.
  await (admin as any)
    .from("unifi_checkin_idempotency")
    .delete()
    .eq("company_id", input.companyId)
    .eq("client_mac", input.clientMac)
    .lte("expires_at", nowIso);
  const { data: created, error } = await (admin as any)
    .from("unifi_checkin_idempotency")
    .insert({
      company_id: input.companyId,
      client_mac: input.clientMac,
      status: "in_progress",
    })
    .select("id")
    .single();
  if (!error && created) return { state: "claimed", id: created.id as string };
  // Corrida com outro pedido simultâneo: relê a trava que venceu.
  const { data: raced } = await (admin as any)
    .from("unifi_checkin_idempotency")
    .select("id, status")
    .eq("company_id", input.companyId)
    .eq("client_mac", input.clientMac)
    .eq("status", "in_progress")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (raced) return { state: "in_progress", id: raced.id as string };
  throw new Error("Não foi possível registrar o check-in. Tente novamente.");
}

export async function finishUnifiCheckin(
  admin: AdminClient,
  input: { id: string; status: "authorized" | "controller_unreachable" },
): Promise<void> {
  await (admin as any)
    .from("unifi_checkin_idempotency")
    .update({ status: input.status })
    .eq("id", input.id);
}

/** Política de sessão da empresa/filial (mesma do hotspot MikroTik). */
type UnifiSessionPolicy = {
  session_timeout_seconds: number | null;
  download_kbps: number | null;
  upload_kbps: number | null;
};

async function resolveUnifiSessionPolicy(
  admin: AdminClient,
  companyId: string,
  branchId: string | null,
): Promise<{ minutes: number; upKbps: number | null; downKbps: number | null }> {
  const policyFields = "session_timeout_seconds, download_kbps, upload_kbps";
  let policy: UnifiSessionPolicy | null = null;
  if (branchId) {
    const { data: branchPolicy } = await (admin as any)
      .from("hotspot_configs")
      .select(policyFields)
      .eq("company_id", companyId)
      .eq("branch_id", branchId)
      .maybeSingle();
    policy = (branchPolicy as UnifiSessionPolicy | null) ?? null;
  }
  if (!policy || policy.session_timeout_seconds == null) {
    const { data: companyPolicy } = await (admin as any)
      .from("hotspot_configs")
      .select(policyFields)
      .eq("company_id", companyId)
      .is("branch_id", null)
      .maybeSingle();
    const company = (companyPolicy as UnifiSessionPolicy | null) ?? null;
    policy = {
      session_timeout_seconds: policy?.session_timeout_seconds ?? company?.session_timeout_seconds ?? null,
      download_kbps: policy?.download_kbps ?? company?.download_kbps ?? null,
      upload_kbps: policy?.upload_kbps ?? company?.upload_kbps ?? null,
    };
  }
  const seconds = policy?.session_timeout_seconds ?? DEFAULT_SESSION_TIMEOUT_SECONDS;
  return {
    minutes: Math.max(1, Math.ceil(seconds / 60)),
    upKbps: policy?.upload_kbps ?? null,
    downKbps: policy?.download_kbps ?? null,
  };
}

async function recordControllerHealth(
  admin: AdminClient,
  controllerId: string,
  status: "ok" | "unreachable" | "auth_error",
  errorMessage: string | null,
): Promise<void> {
  try {
    await (admin as any)
      .from("unifi_controllers")
      .update({
        last_health_status: status,
        last_health_checked_at: new Date().toISOString(),
        last_health_error: errorMessage,
        updated_at: new Date().toISOString(),
      })
      .eq("id", controllerId);
  } catch (error) {
    console.error("[unifi] Não foi possível registrar a saúde do controller:", error);
  }
}

/**
 * Alerta o revendedor (ou o ADM) quando o controller não responde no
 * check-in — no máximo 1 por hora por controller (a chave do evento leva
 * a hora; o upsert ignora duplicados).
 */
async function notifyControllerUnreachable(
  admin: AdminClient,
  controller: UnifiControllerRow,
  companyName: string,
  errorMessage: string,
): Promise<void> {
  try {
    const hour = new Date().toISOString().slice(0, 13).replace(/[-T:]/g, "");
    const { data: recipients } = await admin
      .from("user_roles")
      .select("user_id")
      .or(
        controller.reseller_id
          ? `role.eq.adm,and(role.eq.revenda,reseller_id.eq.${controller.reseller_id})`
          : "role.eq.adm",
      );
    const userIds = Array.from(new Set((recipients ?? []).map((r: any) => r.user_id as string)));
    if (userIds.length === 0) return;
    const rows = userIds.map((userId) => ({
      recipient_user_id: userId,
      event_key: `unifi_controller_unreachable:${controller.id}:${hour}`,
      category: "unifi",
      severity: "warning",
      title: `Controller UniFi sem resposta — ${controller.name}`,
      description:
        `O controller ${controller.name} não respondeu no check-in de ${companyName} (${errorMessage}). ` +
        `Os cadastros foram salvos, mas os visitantes não conseguiram liberar o Wi-Fi. Verifique o controller.`,
      company_id: controller.company_id,
    }));
    await (admin as any)
      .from("system_notifications")
      .upsert(rows, { onConflict: "recipient_user_id,event_key", ignoreDuplicates: true });
  } catch (error) {
    console.error("[unifi] Não foi possível alertar sobre o controller:", error);
  }
}

function safeRedirectUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export type AuthorizeUnifiGuestResult = {
  ok: boolean;
  visitorId: string | null;
  connectionsCount: number;
  alreadyAuthorized: boolean;
  inProgress: boolean;
  controllerUnreachable: boolean;
  redirectUrl: string | null;
};

export const authorizeUnifiGuest = createServerFn({ method: "POST" })
  .validator((data: unknown) => validateAuthorizeUnifiGuestInput(data))
  .handler(async ({ data }): Promise<AuthorizeUnifiGuestResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const clientMac = normalizeMac(data.clientMac);
    if (!clientMac) throw new Error("Não foi possível identificar o dispositivo.");
    const resolved = await resolveUnifiSite(supabaseAdmin, {
      siteName: data.site,
      apMac: data.apMac ?? null,
    });
    if (!resolved) throw new Error("Portal indisponível para este Wi-Fi.");
    const { site, controller } = resolved;

    let slug: string | null = null;
    if (site.branch_id) {
      const { data: branch } = await supabaseAdmin
        .from("branches")
        .select("portal_slug")
        .eq("id", site.branch_id)
        .maybeSingle();
      slug = (branch as { portal_slug?: string | null } | null)?.portal_slug ?? null;
    }
    if (!slug) {
      const { data: company } = await supabaseAdmin
        .from("companies")
        .select("portal_slug")
        .eq("id", site.company_id)
        .maybeSingle();
      slug = (company as { portal_slug?: string | null } | null)?.portal_slug ?? null;
    }
    if (!slug) throw new Error("Portal indisponível para este Wi-Fi.");
    const target = await resolvePortalTarget(supabaseAdmin, slug);
    if (!target) throw new Error("Portal indisponível para este Wi-Fi.");
    if (target.kind === "suspended") {
      throw new Error(
        "O Wi-Fi deste local está temporariamente suspenso. Fale com a equipe do estabelecimento.",
      );
    }

    const request = getRequest();
    const requestIp =
      request?.headers.get("x-vercel-forwarded-for") ||
      request?.headers.get("cf-connecting-ip") ||
      request?.headers.get("x-real-ip") ||
      request?.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "unknown";
    const { data: allowed, error: limiterError } = await (supabaseAdmin as any).rpc(
      "consume_portal_checkin_rate_limit",
      { p_bucket_key: `portal:${target.id}:ip:${requestIp}`, p_limit: 10, p_window_seconds: 60 },
    );
    if (limiterError) {
      console.error("[authorizeUnifiGuest] Rate limiter unavailable:", limiterError);
      throw new Error("Não foi possível validar esta tentativa. Tente novamente em instantes.");
    }
    if (allowed !== true) {
      throw new Error("Muitas tentativas de acesso. Aguarde um minuto e tente novamente.");
    }

    const claim = await claimUnifiCheckin(supabaseAdmin, {
      companyId: target.companyId,
      clientMac,
    });
    if (claim.state === "authorized") {
      return {
        ok: true,
        visitorId: null,
        connectionsCount: 0,
        alreadyAuthorized: true,
        inProgress: false,
        controllerUnreachable: false,
        redirectUrl: safeRedirectUrl(data.originalUrl) ?? target.redirectUrl ?? null,
      };
    }
    if (claim.state === "in_progress") {
      return {
        ok: false,
        visitorId: null,
        connectionsCount: 0,
        alreadyAuthorized: false,
        inProgress: true,
        controllerUnreachable: false,
        redirectUrl: null,
      };
    }

    // O lead é gravado ANTES de falar com o controller: se ele cair, o
    // cadastro não se perde.
    const lead = await registerLead(supabaseAdmin, target, {
      fullName: data.fullName,
      email: data.email,
      countryCode: data.countryCode,
      phone: data.phone,
      city: data.city,
      consent: data.consent,
      marketingConsent: data.marketingConsent,
      ageGroup: data.ageGroup,
      guardianName: data.guardianName,
      guardianConsent: data.guardianConsent,
      consentSource: "wifi_portal",
      consentIp: requestIp,
      portalSlug: slug,
      deviceType: data.deviceType,
      userAgent: data.userAgent,
      mac: clientMac,
      ip: undefined,
      apMac: data.apMac,
    });
    const redirectUrl = safeRedirectUrl(data.originalUrl) ?? target.redirectUrl ?? null;

    const policy = await resolveUnifiSessionPolicy(
      supabaseAdmin,
      target.companyId,
      target.kind === "branch" ? target.id : null,
    );
    try {
      await unifiClient.authorizeGuest(
        toControllerTarget(controller),
        toControllerCreds(controller),
        site.site_name,
        {
          mac: clientMac,
          minutes: policy.minutes,
          upKbps: policy.upKbps ?? undefined,
          downKbps: policy.downKbps ?? undefined,
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const healthStatus =
        error instanceof UnifiControllerError && error.kind === "auth_error"
          ? "auth_error"
          : "unreachable";
      await finishUnifiCheckin(supabaseAdmin, { id: claim.id, status: "controller_unreachable" });
      await recordControllerHealth(supabaseAdmin, controller.id, healthStatus, message);
      await notifyControllerUnreachable(supabaseAdmin, controller, target.companyName, message);
      return {
        ok: true,
        visitorId: lead.visitorId,
        connectionsCount: lead.connectionsCount,
        alreadyAuthorized: false,
        inProgress: false,
        controllerUnreachable: true,
        redirectUrl: null,
      };
    }

    await finishUnifiCheckin(supabaseAdmin, { id: claim.id, status: "authorized" });
    await recordControllerHealth(supabaseAdmin, controller.id, "ok", null);
    try {
      await scheduleAutomationForUnifiCheckin(supabaseAdmin, {
        companyId: target.companyId,
        branchId: target.kind === "branch" ? target.id : null,
        visitorId: lead.visitorId,
        triggerRef: claim.id,
      });
    } catch (error) {
      // Fail-open: as réguas nunca travam a liberação do Wi-Fi.
      console.error("[authorizeUnifiGuest] Falha ao agendar réguas:", error);
    }
    return {
      ok: true,
      visitorId: lead.visitorId,
      connectionsCount: lead.connectionsCount,
      alreadyAuthorized: false,
      inProgress: false,
      controllerUnreachable: false,
      redirectUrl,
    };
  });
