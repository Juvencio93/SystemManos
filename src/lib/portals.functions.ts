import { createServerFn } from "@tanstack/react-start";
import { getBranchDisplayName, getCompanyDisplayName, type Branch } from "@/lib/name-utils";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export type PortalItem = {
  id: string;
  name: string;
  slug: string;
  kind: "Sede" | "Filial" | "Evento";
  detail: string | null;
  campaignName: string | null;
  active: boolean;
  companyId: string;
  companyName: string;
  parentCompanyId?: string | null;
  parentCompanyName?: string | null;
  city?: string | null;
};

/**
 * Flags da empresa que decidem se o portal aparece como ativo na lista.
 * `billing_status` é `string | null` porque a coluna pode não existir no
 * banco antes da migration do Bloco 2 ser aplicada (null = sem suspensão).
 */
export type PortalCompanyFlags = {
  blocked?: boolean | null;
  billing_blocked?: boolean | null;
  status?: string | null;
  portal_active?: boolean | null;
  billing_status?: string | null;
};

/**
 * Portal da empresa (Sede) aparece como ativo?
 * Só 'suspended' tira o portal da lista — 'past_due' (carência) continua
 * com Wi-Fi funcionando, então não muda o active. Nenhum outro status
 * muda aqui: blocked, billing_blocked, status e portal_active seguem
 * valendo como antes.
 */
export function isCompanyPortalActive(company: PortalCompanyFlags): boolean {
  return (
    !company.blocked &&
    !company.billing_blocked &&
    company.status === "ativa" &&
    company.portal_active !== false &&
    company.billing_status !== "suspended"
  );
}

/**
 * Empresa-mãe de uma filial/evento deixa o portal derivado ativo?
 * Mesma regra da Sede, menos o portal_active (que hoje já não entra na
 * conta das filiais/eventos) — só soma a suspensão por falta de pagamento.
 */
export function isParentCompanyPortalActive(
  company: PortalCompanyFlags | null | undefined,
): boolean {
  return (
    !!company &&
    !company.blocked &&
    !company.billing_blocked &&
    company.status === "ativa" &&
    company.billing_status !== "suspended"
  );
}

export const getPortals = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;

    const { data: roles } = await supabase
      .from("user_roles")
      .select("role, company_id, branch_id, reseller_id")
      .eq("user_id", userId);

    if (!roles || roles.length === 0) return { items: [], role: null };

    const ROLE_PRIORITY = ["adm", "matriz", "filial", "revenda"];
    const sorted = [...roles].sort(
      (a, b) => ROLE_PRIORITY.indexOf(a.role) - ROLE_PRIORITY.indexOf(b.role),
    );
    const primary = sorted[0];
    if (!primary) return { items: [], role: null };

    const role = primary.role;

    let companiesQuery = supabase
      .from("companies")
      .select(
        "id, name, trade_name, legal_name, portal_slug, portal_active, city, state, status, blocked, billing_blocked, billing_status, reseller_id",
      );
    let branchesQuery = supabase
      .from("branches")
      .select(
        "id, name, trade_name, legal_name, portal_slug, city, state, active, company_id, is_headquarters, reseller_id",
      );
    let eventsQuery = supabase
      .from("events")
      .select("id, name, portal_slug, location, status, company_id");
    let campaignsQuery = supabase
      .from("campaigns")
      .select("id, name, branch_id, event_id, company_id")
      .eq("status", "ativa");

    if (role === "matriz" && primary.company_id) {
      companiesQuery = companiesQuery.eq("id", primary.company_id);
      branchesQuery = branchesQuery.eq("company_id", primary.company_id);
      eventsQuery = eventsQuery.eq("company_id", primary.company_id);
      campaignsQuery = campaignsQuery.eq("company_id", primary.company_id);
    } else if (role === "filial" && primary.branch_id) {
      const { data: branch } = await supabase
        .from("branches")
        .select("company_id")
        .eq("id", primary.branch_id)
        .single();
      if (branch?.company_id) {
        companiesQuery = companiesQuery.eq("id", branch.company_id);
        branchesQuery = branchesQuery.eq("id", primary.branch_id);
        eventsQuery = eventsQuery.eq("id", "00000000-0000-0000-0000-000000000000"); // UUID zero to return no results safely
        campaignsQuery = campaignsQuery
          .eq("company_id", branch.company_id)
          .eq("branch_id", primary.branch_id);
      } else {
        return { items: [], role };
      }
    } else if (role === "revenda" && primary.reseller_id) {
      companiesQuery = companiesQuery.eq("reseller_id", primary.reseller_id);
      branchesQuery = branchesQuery.eq("reseller_id", primary.reseller_id);
      const { data: resellerCompanies } = await supabase.from("companies").select("id").eq("reseller_id", primary.reseller_id);
      const ids = (resellerCompanies ?? []).map((company) => company.id);
      eventsQuery = ids.length ? eventsQuery.in("company_id", ids) : eventsQuery.eq("company_id", "00000000-0000-0000-0000-000000000000");
      campaignsQuery = ids.length ? campaignsQuery.in("company_id", ids) : campaignsQuery.eq("company_id", "00000000-0000-0000-0000-000000000000");
    }

    const [companiesRes, branchesRes, eventsRes, campaignsRes] = await Promise.all([
      companiesQuery,
      branchesQuery,
      eventsQuery,
      campaignsQuery,
    ]);

    const items: PortalItem[] = [];
    const activeCampaigns = campaignsRes.data || [];
    const companies = companiesRes.data || [];
    const companyMap = new Map(companies.map((c) => [c.id, c]));

    // Add Company Portals
    companies.forEach((company) => {
      items.push({
        id: company.id,
        name: getCompanyDisplayName(company),
        slug: company.portal_slug || `matriz-${company.id.slice(0, 8)}`,
        kind: "Sede",
        detail: [company.city, company.state].filter(Boolean).join(" · ") || null,
        campaignName:
          activeCampaigns.find((c) => c.company_id === company.id && !c.branch_id && !c.event_id)
            ?.name ?? null,
        active: isCompanyPortalActive(company as PortalCompanyFlags),
        companyId: company.id,
        companyName: getCompanyDisplayName(company),
        city: company.city,
      });
    });

    // Add Branch Portals
    (branchesRes.data || []).forEach((b) => {
      if (!b.is_headquarters) {
        const parentCompany = companyMap.get(b.company_id);
        items.push({
          id: b.id,
          name: getBranchDisplayName(b as Branch),
          slug: b.portal_slug || `filial-${b.id.slice(0, 8)}`,
          kind: "Filial",
          detail: [b.city, b.state].filter(Boolean).join(" · ") || null,
          campaignName: activeCampaigns.find((c) => c.branch_id === b.id)?.name ?? null,
          active:
            (b.active ?? false) &&
            isParentCompanyPortalActive(parentCompany as PortalCompanyFlags | null),
          companyId: b.id,
          companyName: getBranchDisplayName(b as Branch),
          parentCompanyId: b.company_id,
          parentCompanyName: parentCompany
            ? getCompanyDisplayName(parentCompany)
            : "Unidade Independente",
          city: b.city,
        });
      }
    });

    // Add Event Portals
    (eventsRes.data || []).forEach((e) => {
      const parentCompany = companyMap.get(e.company_id);
      items.push({
        id: e.id,
        name: e.name || "",
        slug: e.portal_slug || `evento-${e.id.slice(0, 8)}`,
        kind: "Evento",
        detail: e.location || null,
        campaignName: activeCampaigns.find((c) => c.event_id === e.id)?.name ?? null,
        active:
          (e.status === "ativo" || e.status === "planejado") &&
          isParentCompanyPortalActive(parentCompany as PortalCompanyFlags | null),
        companyId: e.id,
        companyName: e.name || "",
        parentCompanyId: e.company_id,
        parentCompanyName: parentCompany ? getCompanyDisplayName(parentCompany) : null,
      });
    });

    return { items, role };
  });
