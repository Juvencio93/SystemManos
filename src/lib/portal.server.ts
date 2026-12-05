import { validateContact } from "@/lib/contact-validation.server";

import { Json } from "@/integrations/supabase/types";
import { z } from "zod";
import { normalizePortalAppearance, type PortalAppearance } from "@/lib/campaign-appearance";
import { normalizePortalCoupon, type PortalCoupon } from "@/lib/portal-coupon";
import { normalizeSponsorDisplayType, type SponsorDisplayType } from "@/lib/campaign-sponsors";

export const portalSlugSchema = z.object({ slug: z.string().trim().min(1).max(120) });

export const WIFI_CONSENT_VERSION = "wifi-privacy-v2-2026-10-07";

export { portalLeadBaseSchema, portalLeadSchema } from "./portal-lead-schema";

export type PortalTarget = {
  kind: "branch" | "event" | "company";
  id: string;
  name: string;
  companyId: string;
  companyName: string;
  location: string | null;
  dailyResetTime: string;
  campaignId: string | null;
  campaignName: string | null; // Note: In DB this is campaigns.name, which user wants to be "Internal Name". But in Portal we should maybe NOT show it? User says: "O campo 'Nome' NÃO deve ser exibido no Portal Cativo."
  campaignDescription: string | null; // This will be "Mensagem do Portal"
  /**
   * Cupom pós-login (04/12): código promocional da campanha ativa, exibido
   * na tela de sucesso. Null = sem cupom configurado (a tela não muda).
   * Só exibição do código — não gera desconto nem valida uso.
   */
  coupon: PortalCoupon | null;
  logoPath: string | null;
  bannerPaths: string[];
  redirectUrl: string | null;
  appearance: PortalAppearance;
  /** Patrocinadores existem apenas em campanhas do tipo Evento. */
  sponsors: PortalSponsorRecord[];
  /**
   * White-label leve (Bloco 2): nome da marca do provedor da empresa
   * (resellers.brand_name). Null = sem marca (mostra "Manos Tech").
   * A logo do CLIENTE continua no topo (precedência); a marca do
   * provedor aparece só como "Fornecido por [marca]" no rodapé.
   */
  resellerBrandName: string | null;
};

/**
 * Empresa com o ciclo suspenso (Bloco 2): o portal não abre o formulário
 * de check-in — o visitante vê uma tela clara ("Wi-Fi temporariamente
 * suspenso") em vez de erro técnico ou tela quebrada. Novos check-ins
 * ficam bloqueados até o revendedor renovar o ciclo.
 */
export type PortalSuspended = {
  kind: "suspended";
  companyId: string;
  companyName: string;
};

export type PortalSponsorRecord = {
  id: string;
  name: string;
  displayType: SponsorDisplayType;
  logoPath: string | null;
  bannerPath: string | null;
  linkUrl: string | null;
};

/**
 * Cupom pós-login da campanha (04/12). Consulta separada e tolerante à
 * migration ainda não aplicada: sem as colunas `coupon_code`/`coupon_terms`
 * a leitura falha e devolve null (sem cupom) — o portal nunca quebra por
 * isso. Sem campanha ativa ou sem código, também é null.
 */
async function campaignCoupon(
  admin: AdminClient,
  campaignId: string | null | undefined,
): Promise<PortalCoupon | null> {
  if (!campaignId) return null;
  try {
    const { data, error } = await (admin as any)
      .from("campaigns")
      .select("coupon_code, coupon_terms")
      .eq("id", campaignId)
      .maybeSingle();
    if (error || !data) return null;
    return normalizePortalCoupon(
      (data as { coupon_code?: string | null }).coupon_code,
      (data as { coupon_terms?: string | null }).coupon_terms,
    );
  } catch {
    return null;
  }
}

/** Busca patrocinadores ativos da campanha (somente campanhas de evento). */
async function eventSponsors(admin: AdminClient, campaignId: string | null | undefined) {
  if (!campaignId) return [] as PortalSponsorRecord[];
  const { data } = await admin
    .from("campaign_sponsors")
    .select("id, name, display_type, logo_path, banner_path, link_url, sort_order")
    .eq("campaign_id", campaignId)
    .eq("active", true)
    .order("sort_order", { ascending: true });

  return (data ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    displayType: normalizeSponsorDisplayType(row.display_type),
    logoPath: row.logo_path ?? null,
    bannerPath: row.banner_path ?? null,
    linkUrl: row.link_url ?? null,
  }));
}

const campaignAppearanceFields =
  "primary_color, accent_color, visual_style, logo_position, button_text, autoplay_enabled, show_arrows, show_indicators, show_progress_bar, quick_info_1, quick_info_2, quick_info_3";

function campaignAppearance(campaign: {
  primary_color?: string | null;
  accent_color?: string | null;
  visual_style?: string | null;
  logo_position?: string | null;
  button_text?: string | null;
  autoplay_enabled?: boolean | null;
  show_arrows?: boolean | null;
  show_indicators?: boolean | null;
  show_progress_bar?: boolean | null;
  quick_info_1?: string | null;
  quick_info_2?: string | null;
  quick_info_3?: string | null;
} | null | undefined): PortalAppearance {
  return normalizePortalAppearance({
    primaryColor: campaign?.primary_color ?? undefined,
    accentColor: campaign?.accent_color ?? undefined,
    visualStyle: campaign?.visual_style as PortalAppearance["visualStyle"] | undefined,
    logoPosition: campaign?.logo_position as PortalAppearance["logoPosition"] | undefined,
    buttonText: campaign?.button_text ?? undefined,
    autoplayEnabled: campaign?.autoplay_enabled ?? undefined,
    showArrows: campaign?.show_arrows ?? undefined,
    showIndicators: campaign?.show_indicators ?? undefined,
    showProgressBar: campaign?.show_progress_bar ?? undefined,
    quickInfo: [campaign?.quick_info_1 ?? "", campaign?.quick_info_2 ?? "", campaign?.quick_info_3 ?? ""],
  });
}

export function toE164(countryCode: string, phone: string) {
  const digits = phone.replace(/\D/g, "");
  return `${countryCode}${digits}`;
}

/** Operational day: before the daily reset time the period still belongs to the previous day. */
export function periodDateFor(dailyResetTime: string, now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  const [rh = "0", rm = "0"] = dailyResetTime.split(":");
  const resetMinutes = Number(rh) * 60 + Number(rm);
  if (minutes >= resetMinutes) return date;
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

type AdminClient = Awaited<typeof import("@/integrations/supabase/client.server")>["supabaseAdmin"];

/**
 * Empresa suspensa por falta de pagamento do ciclo (Bloco 2)?
 * Tolerante à migration ainda não aplicada: sem a coluna
 * `billing_status`, a leitura falha e devolve false (nada suspenso —
 * nenhuma empresa pode estar suspensa antes da migration existir).
 */
export async function isCompanyBillingSuspended(
  admin: AdminClient,
  companyId: string,
): Promise<boolean> {
  const { data, error } = await (admin as any)
    .from("companies")
    .select("billing_status")
    .eq("id", companyId)
    .maybeSingle();
  if (error) return false;
  return (data as { billing_status?: string | null } | null)?.billing_status === "suspended";
}

/**
 * Nome da marca do provedor da empresa (white-label leve, Bloco 2).
 * Null quando a empresa não tem revenda, a revenda não definiu marca ou
 * a migration ainda não foi aplicada (coluna ausente = sem marca).
 */
export async function getResellerBrandNameForCompany(
  admin: AdminClient,
  resellerId: string | null | undefined,
): Promise<string | null> {
  if (!resellerId) return null;
  const { data, error } = await (admin as any)
    .from("resellers")
    .select("brand_name")
    .eq("id", resellerId)
    .maybeSingle();
  if (error) return null;
  const name = (data as { brand_name?: string | null } | null)?.brand_name?.trim();
  return name ? name : null;
}

export async function resolvePortalTarget(
  admin: AdminClient,
  slug: string,
): Promise<PortalTarget | PortalSuspended | null> {
  const clean = slug.trim().toLowerCase();

  // 1. Tentar resolver por Empresa (Matriz)
  const { data: company } = await admin
    .from("companies")
    .select(
      "id, name, trade_name, legal_name, portal_slug, city, state, blocked, billing_blocked, status, logo_url, portal_active, reseller_id",
    )
    .eq("portal_slug", clean)
    .maybeSingle();

  if (
    company &&
    !company.blocked &&
    !company.billing_blocked &&
    company.status === "ativa" &&
    (company as any).portal_active !== false
  ) {
    // Ciclo suspenso (Bloco 2): sem check-in novo — o visitante vê a
    // tela de suspensão, não o formulário.
    if (await isCompanyBillingSuspended(admin, company.id)) {
      return {
        kind: "suspended",
        companyId: company.id,
        companyName: company.trade_name || company.name,
      };
    }
    // Buscar campanha ativa específica para a Matriz (branch_id IS NULL e event_id IS NULL)
    const campaign = await admin
      .from("campaigns")
      .select(`id, name, description, logo_url, banner_urls, redirect_url, ${campaignAppearanceFields}`)
      .eq("company_id", company.id)
      .eq("status", "ativa")
      .is("branch_id", null)
      .is("event_id", null)
      .order("updated_at", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    const campaignData = campaign.data;

    // Identidade Visual: Campanha -> Matriz -> Manos Tech
    let logoPath = campaignData?.logo_url || company.logo_url;

    if (!logoPath) {
      const { data: pSettings } = await admin
        .from("platform_settings")
        .select("logo_url")
        .maybeSingle();
      logoPath =
        pSettings?.logo_url ||
        "https://manostech-system.com.br/manos-tech-logo.png";
    }

    return {
      kind: "company",
      id: company.id,
      name: company.trade_name || company.name,
      companyId: company.id,
      companyName: company.trade_name || company.name,
      location: [company.city, company.state].filter(Boolean).join(" - ") || null,
      dailyResetTime: "06:00",
      campaignId: campaignData?.id ?? null,
      campaignName: campaignData?.name ?? null,
      campaignDescription: campaignData?.description ?? null,
      coupon: await campaignCoupon(admin, campaignData?.id ?? null),
      logoPath: logoPath,
      bannerPaths: campaignData?.banner_urls ?? [],
      redirectUrl: campaignData?.redirect_url ?? null,
      appearance: campaignAppearance(campaignData),
      sponsors: [],
      resellerBrandName: await getResellerBrandNameForCompany(
        admin,
        (company as { reseller_id?: string | null }).reseller_id,
      ),
    };
  }

  // 2. Tentar resolver por Filial
  const { data: branch } = await admin
    .from("branches")
    .select(
      "id, name, trade_name, legal_name, company_id, city, state, daily_reset_time, active, logo_url, is_headquarters, companies(name, trade_name, legal_name, blocked, billing_blocked, status, logo_url, reseller_id)",
    )
    .eq("portal_slug", clean)
    .maybeSingle();

  if (branch && branch.active) {
    const companyData = branch.companies as unknown as {
      blocked: boolean;
      billing_blocked: boolean;
      status: string;
      trade_name: string;
      name: string;
      logo_url: string | null;
      reseller_id: string | null;
    };
    if (
      !companyData ||
      companyData.blocked ||
      companyData.billing_blocked ||
      companyData.status !== "ativa"
    )
      return null;

    // Ciclo suspenso (Bloco 2): sem check-in novo.
    if (await isCompanyBillingSuspended(admin, branch.company_id)) {
      return {
        kind: "suspended",
        companyId: branch.company_id,
        companyName: companyData.trade_name || companyData.name,
      };
    }

    const campaign = await activeCampaign(admin, { branchId: branch.id });

    let logoPath = campaign?.logo_url || branch.logo_url || companyData.logo_url;

    if (!logoPath) {
      const { data: pSettings } = await admin
        .from("platform_settings")
        .select("logo_url")
        .maybeSingle();
      logoPath =
        pSettings?.logo_url ||
        "https://manostech-system.com.br/manos-tech-logo.png";
    }

    return {
      kind: "branch",
      id: branch.id,
      name: branch.trade_name || branch.name,
      companyId: branch.company_id,
      companyName: companyData.trade_name || companyData.name,
      location: [branch.city, branch.state].filter(Boolean).join(" - ") || null,
      dailyResetTime: branch.daily_reset_time,
      campaignId: campaign?.id ?? null,
      campaignName: campaign?.name ?? null,
      campaignDescription: campaign?.description ?? null,
      coupon: await campaignCoupon(admin, campaign?.id ?? null),
      logoPath: logoPath,
      bannerPaths: campaign?.banner_urls ?? [],
      redirectUrl: campaign?.redirect_url ?? null,
      appearance: campaignAppearance(campaign),
      sponsors: [],
      resellerBrandName: await getResellerBrandNameForCompany(admin, companyData.reseller_id),
    };
  }

  const { data: event } = await admin
    .from("events")
    .select(
      "id, name, company_id, location, daily_reset_time, status, companies(name, trade_name, legal_name, blocked, billing_blocked, status, logo_url, reseller_id)",
    )
    .eq("portal_slug", clean)
    .maybeSingle();

  if (event && (event.status === "ativo" || event.status === "planejado")) {
    const company = event.companies as {
      name: string;
      trade_name: string | null;
      legal_name: string | null;
      blocked: boolean;
      billing_blocked: boolean;
      status: string;
      logo_url: string | null;
      reseller_id: string | null;
    } | null;

    if (!company || company.blocked || company.billing_blocked || company.status !== "ativa") return null;

    // Ciclo suspenso (Bloco 2): sem check-in novo.
    if (await isCompanyBillingSuspended(admin, event.company_id)) {
      return {
        kind: "suspended",
        companyId: event.company_id,
        companyName: company.trade_name || company.name,
      };
    }
    const campaign = await activeCampaign(admin, { eventId: event.id });

    // Para eventos: Campanha -> Matriz (via branches com is_headquarters=true) -> Empresa -> Manos Tech
    let logoPath = campaign?.logo_url;

    if (!logoPath) {
      const { data: headquarter } = await admin
        .from("branches")
        .select("logo_url")
        .eq("company_id", event.company_id)
        .eq("is_headquarters", true)
        .maybeSingle();

      logoPath = headquarter?.logo_url || company.logo_url;
    }

    // Fallback final: Logo padrão da Manos Tech (robô)
    if (!logoPath) {
      const { data: pSettings } = await admin
        .from("platform_settings")
        .select("logo_url")
        .maybeSingle();
      logoPath =
        pSettings?.logo_url ||
        "https://manostech-system.com.br/manos-tech-logo.png";
    }

    return {
      kind: "event",
      id: event.id,
      name: event.name,
      companyId: event.company_id,
      companyName: company.trade_name || company.name,
      location: event.location ?? null,
      dailyResetTime: event.daily_reset_time,
      campaignId: campaign?.id ?? null,
      campaignName: campaign?.name ?? null,
      campaignDescription: campaign?.description ?? null,
      coupon: await campaignCoupon(admin, campaign?.id ?? null),
      logoPath: logoPath,
      bannerPaths: campaign?.banner_urls ?? [],
      redirectUrl: campaign?.redirect_url ?? null,
      appearance: campaignAppearance(campaign),
      sponsors: await eventSponsors(admin, campaign?.id),
      resellerBrandName: await getResellerBrandNameForCompany(admin, company.reseller_id),
    };
  }

  return null;
}

async function activeCampaign(admin: AdminClient, scope: { branchId?: string; eventId?: string }) {
  let query = admin
    .from("campaigns")
    .select(`id, name, description, logo_url, banner_urls, redirect_url, ${campaignAppearanceFields}`)
    .eq("status", "ativa")
    .order("updated_at", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1);
  query = scope.branchId
    ? query.eq("branch_id", scope.branchId)
    : query.eq("event_id", scope.eventId!);
  const { data } = await query.maybeSingle();
  return data ?? null;
}

export async function registerLead(
  admin: AdminClient,
  target: PortalTarget,
  input: {
    fullName: string;
    email?: string;
    countryCode: string;
    phone: string;
    city: string; // Obrigatória no check-in
    consent: boolean;
    marketingConsent: boolean;
    consentSource: "wifi_portal" | "privacy_center";
    consentIp?: string | undefined;
    portalSlug: string;
    ageGroup?: "adult" | "minor" | undefined;
    guardianName?: string | undefined;
    guardianConsent?: boolean | undefined;
    deviceType?: string | undefined;
    userAgent?: string | undefined;
    mac?: string | undefined;
    ip?: string | undefined;
    apMac?: string | undefined;
    hotspotLogin?: string | undefined;
    hotspotLoginOnly?: string | undefined;
    hotspotOrig?: string | undefined;
    hotspotLinkOrig?: string | undefined;
  },
) {
  const validation = await validateContact(input.email || undefined, toE164(input.countryCode, input.phone));
  if (validation.status === "invalid") throw new Error("Verifique o número de celular digitado.");

  const phoneE164 = toE164(input.countryCode, input.phone);
  const city = input.city.trim();
  const now = new Date().toISOString();
  const marketingConsent = input.marketingConsent;
  const periodDate = periodDateFor(target.dailyResetTime);

  // 1. Tentar encontrar visitante existente
  const { data: existingVisitor } = await admin
    .from("visitors")
    .select("id, connections_count")
    .eq("company_id", target.companyId)
    .eq("phone_e164", phoneE164)
    .maybeSingle();

  let visitorId = existingVisitor?.id ?? null;
  let globalConnectionsCount = (existingVisitor?.connections_count ?? 0) + 1;

  // 2. Operação Atômica: Upsert Visitante + Registrar Conexão
  // Nota: Supabase não tem transação multi-tabela simples via client
  // Mas podemos garantir que se o visitante falhar, nada acontece.
  // E se o visitante ok, mas conexão falhar, o visitante já está lá (idempotência posterior ajuda).

  // Verificação de idade (ECA Digital): a última declaração vale — um
  // visitante que era menor e hoje é maior deixa de ser marcado como menor.
  const isMinor = input.ageGroup === "minor";
  const guardianName = isMinor ? input.guardianName?.trim() || null : null;
  const guardianConsentAt = isMinor && input.guardianConsent ? now : null;

  try {
    if (visitorId) {
      const { error: updateError } = await admin
        .from("visitors")
        .update({
          full_name: input.fullName,
          email: input.email?.trim() || null,
          city,
          last_seen_at: now,
          connections_count: globalConnectionsCount,
          lgpd_consent: true,
          lgpd_consent_at: now,
          marketing_consent: marketingConsent,
          marketing_consent_at: marketingConsent ? now : null,
          whatsapp_opt_in: marketingConsent,
          whatsapp_opt_in_at: marketingConsent ? now : null,
          marketing_consent_revoked_at: marketingConsent ? null : now,
          consent_version: WIFI_CONSENT_VERSION,
          consent_source: input.consentSource,
          is_minor: isMinor,
          guardian_name: guardianName,
          guardian_consent_at: guardianConsentAt,
        })
        .eq("id", visitorId);

      if (updateError) throw new Error(`Erro ao atualizar visitante: ${updateError.message}`);
    } else {
      const { data: created, error: insertError } = await admin
        .from("visitors")
        .insert({
          company_id: target.companyId,
          full_name: input.fullName,
          email: input.email?.trim() || null,
          phone_e164: phoneE164,
          country_code: input.countryCode,
          city,
          lgpd_consent: true,
          lgpd_consent_at: now,
          marketing_consent: marketingConsent,
          marketing_consent_at: marketingConsent ? now : null,
          whatsapp_opt_in: marketingConsent,
          whatsapp_opt_in_at: marketingConsent ? now : null,
          marketing_consent_revoked_at: null,
          consent_version: WIFI_CONSENT_VERSION,
          consent_source: input.consentSource,
          connections_count: 1,
          is_minor: isMinor,
          guardian_name: guardianName,
          guardian_consent_at: guardianConsentAt,
        })
        .select("id")
        .single();

      if (insertError) throw new Error(`Erro ao criar visitante: ${insertError.message}`);
      visitorId = created.id;
      globalConnectionsCount = 1;
    }

    const { error: consentAuditError } = await (admin as any)
      .from("visitor_consent_events")
      .insert([
        {
          visitor_id: visitorId,
          company_id: target.companyId,
          branch_id: target.kind === "branch" ? target.id : null,
          event_id: target.kind === "event" ? target.id : null,
          campaign_id: target.campaignId,
          purpose: "wifi_access",
          granted: true,
          consent_version: WIFI_CONSENT_VERSION,
          source: input.consentSource,
          portal_slug: input.portalSlug,
          request_ip: input.consentIp ?? null,
          user_agent: input.userAgent ?? null,
        },
        {
          visitor_id: visitorId,
          company_id: target.companyId,
          branch_id: target.kind === "branch" ? target.id : null,
          event_id: target.kind === "event" ? target.id : null,
          campaign_id: target.campaignId,
          purpose: "marketing",
          granted: marketingConsent,
          consent_version: WIFI_CONSENT_VERSION,
          source: input.consentSource,
          portal_slug: input.portalSlug,
          request_ip: input.consentIp ?? null,
          user_agent: input.userAgent ?? null,
        },
      ]);
    if (consentAuditError) {
      throw new Error(`Erro ao registrar consentimento: ${consentAuditError.message}`);
    }

    // Cria ou atualiza o lead da campanha vigente sem alterar o link/QR do portal.
    // O mesmo visitante pode participar de campanhas diferentes, cada uma com seu próprio funil.
    // Funil simplificado: o opt-in É a qualificação (autorizou=interessado, não=sem_interesse).
    const { error: leadError } = await admin.from("crm_leads").upsert(
      {
        company_id: target.companyId,
        campaign_id: target.campaignId,
        visitor_id: visitorId,
        source_branch_id: target.kind === "branch" ? target.id : null,
        source_event_id: target.kind === "event" ? target.id : null,
        whatsapp_opt_in: marketingConsent,
        whatsapp_opt_in_at: marketingConsent ? now : null,
        do_not_contact: !marketingConsent,
        stage: marketingConsent ? "interessado" : "sem_interesse",
        consent_version: WIFI_CONSENT_VERSION,
        updated_at: now,
      },
      { onConflict: "visitor_id,campaign_id" },
    );

    if (leadError) {
      console.error("[registerLead] Falha ao vincular lead à campanha:", leadError);
    }

    // Identificar se é um retorno: busca conexoes ja existentes antes desta operacao
    const { count } = await admin
      .from("connections")
      .select("id", { count: "exact", head: true })
      .eq("company_id", target.companyId)
      .eq("visitor_id", visitorId);

    const isReturning = (count ?? 0) > 0;
    const localConnectionsCount = (count ?? 0) + 1;

    // 3. Idempotência da Conexão: Evitar duplicar no mesmo período se o usuário recarregar/repetir
    const { data: existingConn } = await (
      admin.from("connections") as unknown as {
        select: (c: string) => {
          eq: (
            k: string,
            v: unknown,
          ) => {
            eq: (
              k: string,
              v: unknown,
            ) => {
              eq: (
                k: string,
                v: unknown,
              ) => { maybeSingle: () => Promise<{ data: { id: string } | null }> };
            };
          };
        };
      }
    )
      .select("id")
      .eq("visitor_id", visitorId)
      .eq("period_date", periodDate)
      .eq("company_id", target.companyId)
      .maybeSingle();

    if (!existingConn) {
      const { error: connError } = await (
        admin.from("connections") as unknown as {
          insert: (d: unknown) => Promise<{ error: unknown }>;
        }
      ).insert({
        company_id: target.companyId,
        branch_id: target.kind === "branch" ? target.id : null,
        event_id: target.kind === "event" ? target.id : null,
        campaign_id: target.campaignId,
        visitor_id: visitorId!,
        device_type: input.deviceType || null,
        user_agent: input.userAgent || null,
        mac_address: input.mac || null,
        ip_address: input.ip || null,
        ap_mac: input.apMac || null,
        period_date: periodDate,
        is_returning: (count ?? 0) > 0,
      });
      if (connError)
        throw new Error(`Erro ao registrar conexão: ${(connError as { message: string }).message}`);
    }

    return {
      ok: true as const,
      isReturning,
      visitorId: visitorId!,
      connectionsCount: localConnectionsCount,
    };
  } catch (error: unknown) {
    console.error("[registerLead] Falha crítica:", error);
    throw error;
  }
}
