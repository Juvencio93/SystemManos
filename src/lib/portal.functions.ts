import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

import { portalLeadSchema } from "./portal-lead-schema";
import {
  portalSlugSchema,
  registerLead,
  resolvePortalTarget,
  toE164,
} from "@/lib/portal.server";
import { validateContact } from "@/lib/contact-validation.server";
import { Json } from "@/integrations/supabase/types";
import { HotspotVendor } from "@/lib/adapters";
import { decryptConfigSecrets } from "@/lib/crypto.server";
import {
  issueHotspotAccessGrant,
  safeHotspotLoginUrl,
  type HotspotLogin,
} from "@/lib/hotspot-access.server";
import { normalizeUrl } from "@/lib/url-utils";
import { getPortalPixMode, assertFreePortalMode, type PaidModeSource } from "@/lib/pix-radius.server";
import { applyHotspotUnitFilter } from "@/lib/billing-unit";
import { nextFreeAt as computeNextFreeAt } from "@/lib/pix-paid-mode";
import {
  findActivePixPassForMac,
  findRecentPendingPixPassesForMac,
  verifyAndSettlePixPass,
  normalizePixMac,
  PIX_PASS_RECONNECT_VERIFY_TIMEOUT_MS,
  type PixPassRow,
} from "@/lib/pix-pass.server";
import { loadPixHandoff, type PixHandoffRow } from "@/lib/pix-grant.server";

export type PaidPortalPlan = {
  id: string;
  name: string;
  durationMinutes: number;
  amountCents: number;
  downloadKbps: number | null;
  uploadKbps: number | null;
};

export type PaidPortalData = {
  mode: "gratis" | "pago";
  branchId: string | null;
  /**
   * Origem do modo pago: "manual" (dono ligou a cobrança — pago 24h) ou
   * "auto" (agenda: pago fora do horário de funcionamento). null no
   * grátis. O portal só mostra "Wi-Fi grátis em horário de
   * funcionamento" quando é "auto" — no manual a frase seria mentira.
   */
  paidSource: PaidModeSource;
  /**
   * Item 13/M17 — próxima abertura do Wi-Fi grátis (ISO) e o horário
   * dela no fuso da filial ("08:00"). Só no modo pago automático — no
   * manual o grátis nunca volta sozinho e no grátis não faz sentido.
   * A tela de planos avisa "vale a pena esperar?" quando faltar < 30 min.
   */
  nextFreeAt: string | null;
  nextFreeLabel: string | null;
  /** Só os planos ativos da filial (na tela de compra não aparece inativo). */
  plans: PaidPortalPlan[];
  /** Modo pago sem plano ativo: o portal pago informa "vendas pausadas". */
  salesPaused: boolean;
  /** Dados do handoff cativo (MAC + link-login-only) — sem eles, o portal
      pago mostra os planos mas não consegue liberar nada. */
  hotspot: {
    mac: string | null;
    loginOnlyUrl: string | null;
    handoffId: string | null;
    /** true quando a visita veio do redirecionamento cativo (handoff fresco):
        com passe ativo, o portal reconecta sozinho (renovação). */
    captiveReturn: boolean;
  };
  /** Passe pago ativo deste MAC (reconexão sem pagar de novo). */
  activePaidPass: {
    txid: string;
    planName: string | null;
    expiresAt: string | null;
    passSecondsLeft: number;
    rescueCode: string | null;
  } | null;
};

const EMPTY_PAID_DATA: PaidPortalData = {
  mode: "gratis",
  branchId: null,
  paidSource: null,
  nextFreeAt: null,
  nextFreeLabel: null,
  plans: [],
  salesPaused: false,
  hotspot: { mac: null, loginOnlyUrl: null, handoffId: null, captiveReturn: false },
  activePaidPass: null,
};

function readHandoffCookie(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const raw = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("manos_hotspot_handoff="))
    ?.slice("manos_hotspot_handoff=".length);
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Caixa Extra v1 (PR 3, §6.1): decide o modo do alvo do portal e monta
 * os dados do portal pago. Fail-open: qualquer falha (config ausente,
 * PSP não validado, banco indisponível) devolve GRÁTIS — o portal
 * gratuito continua funcionando exatamente como hoje.
 *
 * Empresa (matriz cadastrada sem filial separada) usa a config e os
 * planos da filial sede — o portal da empresa vende como se fosse o
 * da sede. Filial usa a própria config. Evento nunca vende.
 *
 * O MAC e o link-login-only vêm do handoff cativo (cookie) ou, como
 * retaguarda, dos parâmetros da URL (?mac=, ?link-login-only=).
 *
 * O código de resgate (Fase 1, A1) NÃO segue essa retaguarda: ele só é
 * devolvido quando o MAC veio do handoff válido e bate com o do passe.
 * O `?mac=` da URL basta para ACHAR o passe pago (e mostrar o tempo
 * restante), mas nunca para ver o código — o MAC é visível na rede
 * (ARP) e qualquer estranho no Wi-Fi copiaria o código da vítima.
 */
async function getPaidPortalData(
  admin: any,
  target: { kind: string; id: string; companyId: string },
  request: Request | undefined,
): Promise<PaidPortalData> {
  const now = new Date();

  let handoff: PixHandoffRow | null = null;
  let handoffId: string | null = null;
  let urlMac: string | null = null;
  let urlLoginOnly: string | null = null;
  if (request) {
    try {
      const url = new URL(request.url);
      urlMac = normalizePixMac(url.searchParams.get("mac") ?? undefined);
      urlLoginOnly = url.searchParams.get("link-login-only") ?? null;
    } catch {
      // URL inválida: segue sem os parâmetros.
    }
    handoffId = readHandoffCookie(request.headers.get("cookie"));
    handoff = await loadPixHandoff(admin, handoffId);
  }

  const handoffMac = normalizePixMac(handoff?.mac_address ?? undefined);
  const mac = handoffMac ?? urlMac;
  const loginOnlyUrl = handoff?.login_only_url ?? urlLoginOnly;
  const hotspot: PaidPortalData["hotspot"] = {
    mac,
    loginOnlyUrl,
    handoffId: handoff?.id ?? handoffId,
    captiveReturn: Boolean(handoff),
  };

  const { mode, branchId, paidSource, config } = await getPortalPixMode(admin, target, now);
  if (!branchId || mode !== "pago") {
    return { ...EMPTY_PAID_DATA, branchId, hotspot };
  }

  // Item 13/M17 — no automático, a próxima abertura do grátis. No manual
  // o grátis nunca volta sozinho: null.
  let nextFreeAt: string | null = null;
  let nextFreeLabel: string | null = null;
  if (paidSource === "auto" && config) {
    const next = computeNextFreeAt({
      manualOverride: config.manual_override,
      autoSchedule: config.auto_schedule,
      timezone: config.timezone ?? "America/Sao_Paulo",
      now,
    });
    if (next) {
      nextFreeAt = next.toISOString();
      nextFreeLabel = new Intl.DateTimeFormat("pt-BR", {
        timeZone: config.timezone ?? "America/Sao_Paulo",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(next);
    }
  }

  const { data: plansData } = await admin
    .from("wifi_paid_plans")
    .select("id, name, duration_minutes, amount_cents, download_kbps, upload_kbps")
    .eq("company_id", target.companyId)
    .eq("branch_id", branchId)
    .eq("is_active", true)
    .order("amount_cents", { ascending: true });
  const plans: PaidPortalPlan[] = Array.isArray(plansData)
    ? (plansData as Array<Record<string, unknown>>).map((row) => ({
        id: String(row["id"]),
        name: String(row["name"] ?? ""),
        durationMinutes: Number(row["duration_minutes"] ?? 0),
        amountCents: Number(row["amount_cents"] ?? 0),
        downloadKbps: (row["download_kbps"] as number | null) ?? null,
        uploadKbps: (row["upload_kbps"] as number | null) ?? null,
      }))
    : [];

  let activePaidPass: PaidPortalData["activePaidPass"] = null;
  if (mac) {
    const unit = { companyId: target.companyId, branchId };
    let pass: PixPassRow | null = await findActivePixPassForMac(admin, unit, mac, now);
    if (!pass) {
      // Confirmação automática (PR #267): sem passe pago, pode haver um
      // passe pendente que já foi pago no banco — a página do portal
      // morreu quando a cortesia deu internet e nunca confirmou. O
      // servidor verifica os pendentes recentes do MAC na API do PSP
      // AGORA, na carga do portal, e dá baixa se pago (claim de 30 s;
      // idempotente). Fase 3, item 17 (M5): verifica TODOS os pendentes
      // recentes, não só o mais novo — quem pagou o QR antigo e gerou
      // outro depois liberava só pelo cron. (M10): timeout curto de 5 s
      // — PSP lento não trava o carregamento do portal; o cron e o
      // polling confirmam depois. Se o PSP falhar, o portal segue normal
      // mostrando os planos — nada trava.
      try {
        const pendings = await findRecentPendingPixPassesForMac(admin, unit, mac, now);
        for (const pending of pendings) {
          const outcome = await verifyAndSettlePixPass(admin, pending, {
            source: "reconnect",
            verifyTimeoutMs: PIX_PASS_RECONNECT_VERIFY_TIMEOUT_MS,
          });
          if (outcome.outcome === "applied" || outcome.outcome === "duplicate") {
            pass = await findActivePixPassForMac(admin, unit, mac, now);
            break;
          }
        }
      } catch (error) {
        console.error("[portal] settle on reconnect failed:", error);
      }
    }
    if (pass) {
      const expiresMs = pass.expires_at ? Date.parse(pass.expires_at) : NaN;
      // A1: o código só vai para o aparelho do handoff — nunca para quem
      // só passou `?mac=` na URL. Sem handoff (ou com MAC divergente), a
      // tela mostra o tempo restante, sem o código.
      const passMac = normalizePixMac(pass.mac_address ?? undefined);
      const rescueCode =
        handoffMac && passMac && handoffMac === passMac ? pass.rescue_code : null;
      activePaidPass = {
        txid: pass.txid,
        planName: pass.plan_name,
        expiresAt: pass.expires_at,
        passSecondsLeft: Number.isFinite(expiresMs)
          ? Math.max(0, Math.floor((expiresMs - now.getTime()) / 1000))
          : 0,
        rescueCode,
      };
    }
  }

  return {
    mode: "pago",
    branchId,
    paidSource,
    nextFreeAt,
    nextFreeLabel,
    plans,
    salesPaused: plans.length === 0,
    hotspot,
    activePaidPass,
  };
}

export const getPortal = createServerFn({ method: "GET" })
  .validator((data: unknown) => portalSlugSchema.parse(data))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const target = await resolvePortalTarget(supabaseAdmin, data.slug);
    if (!target) return null;

    // Ciclo suspenso (Bloco 2): a rota mostra a tela de suspensão em vez
    // do formulário — sem check-in novo e sem erro técnico.
    if (target.kind === "suspended") {
      return { suspended: true as const, companyName: target.companyName };
    }

    // Os assets do portal (logo, banners, patrocinadores) são exibidos para
    // QUALQUER visitante do Wi-Fi cativo: o bucket "campaign-assets" é público
    // para leitura (ver migration correspondente). Por isso usamos URL pública
    // ESTÁVEL em vez de assinada — cada portal gera a mesma URL, permitindo
    // cache de navegador + CDN e eliminando o re-download a cada visita
    // (o Storage era 95% do egress do projeto em 17/10/2026).
    const publicUrlFor = (path: string | null) => {
      if (!path) return null;
      // Se já é uma URL completa (pública ou legada), mantém como está
      if (path.startsWith("http")) return path;
      const { data } = supabaseAdmin.storage.from("campaign-assets").getPublicUrl(path);
      return data?.publicUrl ?? null;
    };

    const logoUrl = publicUrlFor(target.logoPath);

    const bannerUrls = (target.bannerPaths ?? [])
      .map((path) => publicUrlFor(path))
      .filter((url): url is string => Boolean(url));

    // Patrocinadores só existem em campanhas do tipo Evento (garantido no servidor).
    const sponsors =
      target.kind === "event"
        ? target.sponsors.map((sponsor) => ({
            id: sponsor.id,
            name: sponsor.name,
            displayType: sponsor.displayType,
            logoUrl: publicUrlFor(sponsor.logoPath),
            bannerUrl: publicUrlFor(sponsor.bannerPath),
            linkUrl: sponsor.linkUrl,
          }))
        : [];

    return {
      kind: target.kind,
      name: target.name,
      companyName: target.companyName,
      location: target.location,
      campaignName: target.campaignName,
      campaignDescription: target.campaignDescription,
      coupon: target.coupon ?? null,
      logoUrl,
      bannerUrls,
      redirectUrl: target.redirectUrl,
      appearance: target.appearance,
      sponsors,
      resellerBrandName: target.resellerBrandName,
      // Caixa Extra v1 (PR 3): modo pago, planos, passe ativo e handoff.
      // Em modo grátis o portal é exatamente o de hoje.
      paid: await getPaidPortalData(supabaseAdmin, target, getRequest()),
    };
  });

export const submitPortalLead = createServerFn({ method: "POST" })
  .validator((data: unknown) => portalLeadSchema.parse(data))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const target = await resolvePortalTarget(supabaseAdmin, data.slug);
    if (!target) throw new Error("Portal indisponivel");
    if (target.kind === "suspended") {
      throw new Error(
        "O Wi-Fi deste local está temporariamente suspenso. Fale com a equipe do estabelecimento.",
      );
    }

    // Item 13/M19 — virada grátis→pago no meio do preenchimento: recusar
    // com erro leigo em vez de emitir um grant que o RADIUS recusaria.
    await assertFreePortalMode(supabaseAdmin, target);

    // Throttle public check-ins before any visitor, lead or connection writes.
    const request = getRequest();
    const { data: handoff } = data.hotspotHandoff
      ? await (supabaseAdmin as any)
          .from("hotspot_portal_handoffs")
          .select("id, device_id, assignment_version, mac_address, ip_address, ap_mac, login_only_url, origin_url")
          .eq("id", data.hotspotHandoff)
          .eq("slug", data.slug)
          .is("consumed_at", null)
          .gt("expires_at", new Date().toISOString())
          .maybeSingle()
      : { data: null };
    if (data.hotspotHandoff && !handoff) throw new Error("A configuração do Wi-Fi mudou. Reconecte à rede para continuar.");
    const hotspotData = handoff
      ? {
          ...data,
          mac: handoff.mac_address,
          ip: handoff.ip_address,
          apMac: handoff.ap_mac,
          hotspotLoginOnly: handoff.login_only_url,
          hotspotOrig: handoff.origin_url,
          hotspotLogin: undefined,
          hotspotLinkOrig: undefined,
        }
      : data;
    const requestIp = request?.headers.get("x-vercel-forwarded-for")
      || request?.headers.get("cf-connecting-ip")
      || request?.headers.get("x-real-ip")
      || request?.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
      || "unknown";
    const limiterIdentity = "ip:" + requestIp;
    const limiterKey = "portal:" + target.id + ":" + limiterIdentity;
    const { data: allowed, error: limiterError } = await (supabaseAdmin as any).rpc(
      "consume_portal_checkin_rate_limit",
      { p_bucket_key: limiterKey, p_limit: 10, p_window_seconds: 60 },
    );
    if (limiterError) {
      console.error("[submitPortalLead] Rate limiter unavailable:", limiterError);
      throw new Error("Não foi possível validar esta tentativa. Tente novamente em instantes.");
    }
    if (allowed !== true) {
      throw new Error("Muitas tentativas de acesso. Aguarde um minuto e tente novamente.");
    }

    const contactValidation = await validateContact(data.email || undefined, toE164(data.countryCode, data.phone));
    if (contactValidation.status === "invalid") {
      throw new Error("Verifique o número de celular digitado.");
    }
    let hotspotAccess: HotspotLogin | null = null;
    let isPendingHotspotAuthorization = false;

    // MikroTik is released by a short-lived credential that FreeRADIUS validates
    // through the private API. No router or RADIUS secret is ever sent to browser.
    if (hotspotData.mac && hotspotData.ip && target.kind !== "event") {
      // Convenção do hotspot: empresa → `branch_id NULL` (a Sede). O
      // ternário vive só em `applyHotspotUnitFilter`.
      const hotspotQuery = applyHotspotUnitFilter(
        supabaseAdmin
          .from("hotspot_configs")
          .select("vendor, config, checkin_limit, checkin_block_minutes"),
        target.companyId,
        target.kind === "branch" ? target.id : null,
      );

      const { data: hotspot } = (await hotspotQuery.maybeSingle()) as {
        data: { vendor: HotspotVendor; config: Json; checkin_limit?: number | null; checkin_block_minutes?: number | null } | null;
      };

      if (hotspot?.vendor === "mikrotik_hotspot" || hotspot?.vendor === "mikrotik") {
        const mac = hotspotData.mac.replace(/[^a-fA-F0-9]/g, "").toUpperCase().match(/.{2}/g)?.join(":");
        if (!mac) throw new Error("Não foi possível identificar o dispositivo no HotSpot.");
        const { data: limitState, error: limitError } = await (supabaseAdmin as any).rpc(
          "check_hotspot_mac_checkin_limit",
          { p_target_id: target.id, p_mac_address: mac, p_limit: hotspot.checkin_limit ?? 3, p_block_minutes: hotspot.checkin_block_minutes ?? 30 },
        );
        if (limitError) throw new Error("Não foi possível validar o limite de check-ins.");
        const limit = Array.isArray(limitState) ? limitState[0] : limitState;
        if (limit?.blocked) {
          return { ok: true as const, isReturning: false, visitorId: null, connectionsCount: 0, hotspotReturnUrl: null, hotspotAccess: null, checkinBlocked: true, blockedUntil: limit.blocked_until };
        }
        const loginUrl = safeHotspotLoginUrl(hotspotData.hotspotLoginOnly);
        if (!loginUrl) {
          throw new Error("Não foi possível confirmar o endereço local do HotSpot.");
        }
        if (!handoff?.device_id) throw new Error("Abra o portal pela rede Wi-Fi para continuar.");
        hotspotAccess = await issueHotspotAccessGrant(supabaseAdmin, {
          deviceId: handoff.device_id,
          assignmentVersion: handoff.assignment_version,
          companyId: target.companyId,
          portalTargetId: target.id,
          portalTargetKind: target.kind,
          mac: hotspotData.mac,
          loginUrl,
          pendingCheckin: {
            slug: data.slug,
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
            portalSlug: data.slug,
            ...(data.deviceType ? { deviceType: data.deviceType } : {}),
            ...(data.userAgent ? { userAgent: data.userAgent } : {}),
            mac: hotspotData.mac,
            ip: hotspotData.ip,
            apMac: hotspotData.apMac,
          },
          // The campaign redirect is the visitor's intended destination.  It
          // must win over RouterOS's original-request fields, which are often
          // a captive-portal probe URL rather than the configured campaign URL.
          destination: normalizeUrl(target.redirectUrl) ?? hotspotData.hotspotOrig ?? hotspotData.hotspotLinkOrig ?? null,
        });
        await (supabaseAdmin as any)
          .from("hotspot_portal_handoffs")
          .update({ consumed_at: new Date().toISOString() })
          .eq("id", handoff?.id ?? "");
        isPendingHotspotAuthorization = true;
      } else if (hotspot) {
        const { getAdapter } = await import("./adapters");
        const adapter = getAdapter(hotspot.vendor);
        await adapter.release({
          mac: hotspotData.mac,
          ip: hotspotData.ip,
          username: data.email,
          // O `config` pode trazer segredos cifrados (chaves conhecidas,
          // ver `HOTSPOT_CONFIG_SECRET_KEYS`): decifra antes de entregar ao
          // adaptador do fornecedor. Valores legados em claro passam como estão.
          config: decryptConfigSecrets(hotspot.config || {}) as Json,
        });
      }
    }

    const leadResult = isPendingHotspotAuthorization
      ? { ok: true as const, isReturning: false, visitorId: null, connectionsCount: 0 }
      : await registerLead(supabaseAdmin, target, {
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
          portalSlug: data.slug,
          deviceType: data.deviceType,
          userAgent: data.userAgent,
          mac: hotspotData.mac,
          ip: hotspotData.ip,
          apMac: hotspotData.apMac,
          hotspotLogin: hotspotData.hotspotLogin,
          hotspotLoginOnly: hotspotData.hotspotLoginOnly,
          hotspotOrig: hotspotData.hotspotOrig,
          hotspotLinkOrig: hotspotData.hotspotLinkOrig,
        });

    const hotspotReturnUrl = hotspotAccess?.loginUrl ?? (hotspotData.hotspotLoginOnly || hotspotData.hotspotLogin || null);
    return { ...leadResult, hotspotReturnUrl, hotspotAccess, checkinBlocked: false, blockedUntil: null };
  });

