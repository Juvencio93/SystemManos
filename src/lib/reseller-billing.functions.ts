/**
 * Carteira do cliente da revenda (Bloco 2) — server functions.
 *
 * O que a carteira mostra, por empresa vinculada: equipamentos (RBs),
 * status do ciclo (Em dia / Carência — X dias restantes / Suspensa),
 * próxima renovação e o botão "Renovar agora" (só carência e suspensa),
 * mais o extrato de créditos (débitos por ciclo).
 *
 * Segurança de deploy: tudo aqui tolera a migration ainda não aplicada.
 * Se as colunas de ciclo ou a tabela de consumo não existirem, a função
 * devolve `{ available: false }` e a tela simplesmente não mostra a
 * carteira — em vez de quebrar a página de créditos inteira.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { logAdminAction } from "./admin-audit-log.server";
import {
  canRenewNow,
  effectivePeriodEndIso,
  graceDaysRemaining,
} from "./reseller-billing.constants";
import { renewResellerCompanyNow, type BillingAdminClient } from "./reseller-billing-renewal.server";

type CallerScope = { kind: "adm" } | { kind: "revenda"; resellerId: string };

export async function resolveResellerScope(
  supabaseAdmin: Awaited<typeof import("@/integrations/supabase/client.server")>["supabaseAdmin"],
  userId: string,
): Promise<CallerScope> {
  const { data, error } = await supabaseAdmin
    .from("user_roles")
    .select("role, reseller_id")
    .eq("user_id", userId);
  if (error) throw new Error("Não foi possível validar suas permissões.");
  if (data?.some((role) => role.role === "adm")) return { kind: "adm" };
  const resellerId = data?.find((role) => role.role === "revenda")?.reseller_id ?? null;
  if (!resellerId) throw new Error("Sua conta de revenda não está vinculada a uma rede.");
  return { kind: "revenda", resellerId };
}

/** O revendedor só opera a própria rede; o ADM opera qualquer uma. */
export function scopeResellerId(
  scope: CallerScope,
  requestedResellerId?: string | null,
): string {
  if (scope.kind === "adm") {
    if (!requestedResellerId) throw new Error("Informe a revenda.");
    return requestedResellerId;
  }
  if (requestedResellerId && requestedResellerId !== scope.resellerId) {
    throw new Error("Sem permissão para ver esta rede.");
  }
  return scope.resellerId;
}

const MISSING_BILLING_SCHEMA_HINTS = [
  "billing_status",
  "current_cycle",
  "current_period_end",
  "grace_period_end",
  "reseller_credit_consumptions",
];

function isMissingBillingSchema(error: { message?: string; code?: string } | null): boolean {
  if (!error) return false;
  if (error.code === "PGRST204" || error.code === "PGRST202") return true;
  const text = `${error.message ?? ""}`.toLowerCase();
  return MISSING_BILLING_SCHEMA_HINTS.some((hint) => text.includes(hint));
}

export type WalletCompany = {
  id: string;
  name: string | null;
  tradeName: string | null;
  monthlyPrice: number;
  units: number;
  equipmentCount: number;
  billingStatus: string;
  currentCycle: number;
  currentPeriodEnd: string | null;
  gracePeriodEnd: string | null;
  graceDaysRemaining: number;
  canRenewNow: boolean;
};

export type WalletStatementEntry = {
  id: string;
  companyId: string;
  companyName: string;
  cycleNumber: number;
  debitedAt: string;
  lotExpiresAt: string | null;
};

export type ResellerClientWallet =
  | { available: false }
  | {
      available: true;
      balance: number;
      companies: WalletCompany[];
      statement: WalletStatementEntry[];
    };

/** Linhas do Supabase lidas com `(supabaseAdmin as any)` — o cliente tipado
 *  ainda não conhece as colunas novas até a migration ser aplicada; os
 *  tipos aqui evitam o `Record<string, any>` (que o tsc rejeita com
 *  `noPropertyAccessFromIndexSignature`). */
type WalletCompanyRow = {
  id: string;
  name: string | null;
  trade_name: string | null;
  monthly_price: number | null;
  billing_status: string | null;
  current_cycle: number | null;
  current_period_end: string | null;
  grace_period_end: string | null;
  created_at: string | null;
  branches: { active: boolean; is_headquarters: boolean }[] | null;
};

type WalletConsumptionRow = {
  id: string;
  company_id: string;
  cycle_number: number | null;
  debited_at: string;
  reseller_credit_lots: { expires_at: string | null } | null;
  companies: { name: string | null; trade_name: string | null } | null;
};

export const getResellerClientWallet = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    z.object({ resellerId: z.string().uuid().optional() }).parse(data),
  )
  .handler(async ({ data, context }): Promise<ResellerClientWallet> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const scope = await resolveResellerScope(supabaseAdmin, context.userId);
    const resellerId = scopeResellerId(scope, data.resellerId ?? null);

    const { data: companies, error: companiesError } = await (supabaseAdmin as any)
      .from("companies")
      .select(
        "id, name, trade_name, monthly_price, reseller_id, billing_status, current_cycle, current_period_end, grace_period_end, created_at, branches(id, active, is_headquarters)",
      )
      .eq("reseller_id", resellerId)
      .order("name");
    if (companiesError) {
      if (isMissingBillingSchema(companiesError)) return { available: false };
      throw new Error("Não foi possível carregar as empresas da rede.");
    }
    const companyList = (companies ?? []) as WalletCompanyRow[];
    const companyIds = companyList.map((c) => c.id);

    const { data: devices, error: devicesError } = await (supabaseAdmin as any)
      .from("hotspot_devices")
      .select("company_id")
      .in("company_id", companyIds.length ? companyIds : ["00000000-0000-0000-0000-000000000000"]);
    if (devicesError) throw new Error("Não foi possível carregar os equipamentos.");
    const equipmentByCompany = new Map<string, number>();
    for (const device of (devices ?? []) as { company_id: string }[]) {
      equipmentByCompany.set(device.company_id, (equipmentByCompany.get(device.company_id) ?? 0) + 1);
    }

    const { data: consumptions, error: consumptionsError } = await (supabaseAdmin as any)
      .from("reseller_credit_consumptions")
      .select("id, company_id, cycle_number, debited_at, lot_id, reseller_credit_lots(expires_at), companies(name, trade_name)")
      .eq("reseller_id", resellerId)
      .order("debited_at", { ascending: false })
      .limit(50);
    if (consumptionsError) {
      if (isMissingBillingSchema(consumptionsError)) return { available: false };
      throw new Error("Não foi possível carregar o extrato de créditos.");
    }

    const { data: lots } = await (supabaseAdmin as any)
      .from("reseller_credit_lots")
      .select("remaining_quantity, expires_at")
      .eq("reseller_id", resellerId);
    const balance = ((lots ?? []) as { remaining_quantity: number; expires_at: string }[])
      .filter((lot) => lot.remaining_quantity > 0 && new Date(lot.expires_at) > new Date())
      .reduce((total, lot) => total + lot.remaining_quantity, 0);

    const nowIso = new Date().toISOString();
    return {
      available: true,
      balance,
      companies: companyList.map((company) => {
        const branches = company.branches ?? [];
        const status = company.billing_status ?? "active";
        const periodEnd = effectivePeriodEndIso(company.current_period_end, company.created_at);
        return {
          id: company.id,
          name: company.name ?? null,
          tradeName: company.trade_name ?? null,
          monthlyPrice: Number(company.monthly_price ?? 0),
          units:
            1 + branches.filter((b) => b.active && !b.is_headquarters).length,
          equipmentCount: equipmentByCompany.get(company.id) ?? 0,
          billingStatus: status,
          currentCycle: Number(company.current_cycle ?? 1),
          currentPeriodEnd: periodEnd,
          gracePeriodEnd: company.grace_period_end ?? null,
          graceDaysRemaining: graceDaysRemaining(company.grace_period_end, nowIso),
          canRenewNow: canRenewNow(status),
        } satisfies WalletCompany;
      }),
      statement: ((consumptions ?? []) as WalletConsumptionRow[]).map((row) => ({
        id: row.id,
        companyId: row.company_id,
        companyName: row.companies?.trade_name ?? row.companies?.name ?? "Empresa",
        cycleNumber: Number(row.cycle_number ?? 0),
        debitedAt: row.debited_at,
        lotExpiresAt: row.reseller_credit_lots?.expires_at ?? null,
      })),
    };
  });

/** 'Renovar agora' da carteira — só carência e suspensa, com saldo. */
export const renewCompanyNow = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => z.object({ companyId: z.string().uuid() }).parse(data))
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const scope = await resolveResellerScope(supabaseAdmin, context.userId);
    const resellerId =
      scope.kind === "adm"
        ? await (async () => {
            const { data: company } = await (supabaseAdmin as any)
              .from("companies")
              .select("reseller_id")
              .eq("id", data.companyId)
              .maybeSingle();
            if (!company?.reseller_id) throw new Error("Empresa sem revenda vinculada.");
            return company.reseller_id as string;
          })()
        : scope.resellerId;
    const result = await renewResellerCompanyNow(
      supabaseAdmin as unknown as BillingAdminClient,
      { companyId: data.companyId, resellerId },
    );
    await logAdminAction(supabaseAdmin, {
      userId: context.userId,
      action: "reseller.billing_renewed",
      companyId: data.companyId,
      details: { manual: true },
    });
    return result;
  });
