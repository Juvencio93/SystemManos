/**
 * Motor de renovação do ciclo de faturamento da revenda (Bloco 2).
 *
 * Regras (decisões do Gabriel, 29/11):
 * - Fim do período (30 dias) com saldo >= 1 crédito: debita 1 crédito
 *   sozinho (FIFO do lote válido mais antigo), cycle+1, period_end +30d,
 *   segue active. Um débito por empresa por ciclo — a trava é o UNIQUE
 *   (company_id, cycle_number) em reseller_credit_consumptions: o cron e
 *   o webhook PIX Asaas podem concorrer, e quem chega segundo recebe
 *   'already_debited' em vez de debitar duas vezes.
 * - Sem saldo no fim do período: past_due, carência de GRACE_PERIOD_DAYS
 *   (5) com o Wi-Fi funcionando. Fim da carência: suspended (bloqueia
 *   novos check-ins no portal). Com saldo de novo, qualquer dos dois
 *   estados renova sozinho no próximo ciclo do job (ou no 'Renovar agora'
 *   / na confirmação do PIX Asaas).
 * - UMA transição por empresa por passada: se o novo period_end já estiver
 *   no passado (pagamento muito atrasado), o próximo ciclo só é debitado
 *   na passada seguinte — nunca vários débitos de uma vez.
 *
 * Segurança de deploy: o código pode ir para produção ANTES da migration
 * (20261130120000). Se as colunas/tabela/RPC ainda não existirem, o job
 * responde `{ available: false }` (no-op) em vez de quebrar — o mesmo
 * padrão defensivo do webhook Asaas quando a integração não foi aplicada.
 *
 * O débito em si vive na RPC `reseller_debit_credit_for_cycle` (migration):
 * este arquivo só orquestra (busca vencidas, chama a RPC, avança o ciclo).
 */

import {
  addDaysIso,
  GRACE_PERIOD_DAYS,
  RENEWAL_CYCLE_DAYS,
} from "./reseller-billing.constants";
import { logAdminAction } from "./admin-audit-log.server";

export type BillingCompanyRow = {
  id: string;
  name: string | null;
  trade_name: string | null;
  reseller_id: string | null;
  billing_status: string | null;
  current_cycle: number | null;
  current_period_end: string | null;
  grace_period_end: string | null;
  created_at: string;
  monthly_price: number | null;
};

/** Cliente mínimo do Supabase usado pelo motor (o real ou um fake de teste). */
export type BillingAdminClient = {
  from: (table: string) => any;
  rpc: (fn: string, args?: Record<string, unknown>) => Promise<{
    data: unknown;
    error: { message?: string; code?: string } | null;
  }>;
};

export type RenewalSummary = {
  available: boolean;
  reason?: string;
  processed: number;
  initialized: number;
  renewed: number;
  toPastDue: number;
  suspended: number;
  stillPastDue: number;
  stillSuspended: number;
  errors: string[];
};

export type CompanyTransition =
  | "initialized"
  | "renewed"
  | "to_past_due"
  | "suspended"
  | "still_past_due"
  | "still_suspended"
  | "skipped";

const BILLING_COMPANY_COLUMNS =
  "id, name, trade_name, reseller_id, billing_status, current_cycle, current_period_end, grace_period_end, created_at, monthly_price";

const MISSING_SCHEMA_HINTS = [
  "billing_status",
  "current_cycle",
  "current_period_end",
  "grace_period_end",
  "reseller_credit_consumptions",
  "reseller_debit_credit_for_cycle",
];

function isMissingBillingSchema(error: { message?: string; code?: string } | null): boolean {
  if (!error) return false;
  if (error.code === "PGRST204" || error.code === "PGRST202") return true;
  const text = `${error.message ?? ""}`.toLowerCase();
  return MISSING_SCHEMA_HINTS.some((hint) => text.includes(hint));
}

type DebitResult = { debited: boolean; reason?: string; lot_id?: string | null };

async function debitCycle(
  admin: BillingAdminClient,
  companyId: string,
  cycleNumber: number,
): Promise<DebitResult> {
  const { data, error } = await (admin as any).rpc("reseller_debit_credit_for_cycle", {
    p_company_id: companyId,
    p_cycle_number: cycleNumber,
  });
  if (error) {
    if (isMissingBillingSchema(error)) {
      const err = new Error("migration_not_applied") as Error & { code?: string };
      err.code = "BILLING_SCHEMA_MISSING";
      throw err;
    }
    throw new Error(error.message ?? "Falha ao debitar o crédito do ciclo.");
  }
  const result = (data ?? {}) as DebitResult;
  return {
    debited: Boolean(result.debited),
    ...(result.reason ? { reason: result.reason } : {}),
    lot_id: result.lot_id ?? null,
  };
}

async function updateCompanyBilling(
  admin: BillingAdminClient,
  companyId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await (admin as any)
    .from("companies")
    .update(patch)
    .eq("id", companyId);
  if (error) throw new Error(error.message ?? "Falha ao atualizar o ciclo da empresa.");
}

/**
 * Inicializa o ciclo de uma empresa vinculada que ainda não tem período:
 * period_end = created_at + 30 dias e registro do ciclo 1 a partir da
 * alocação de matriz já existente (mesmo backfill da migration, para
 * empresas vinculadas depois dela — o débito em si já aconteceu na
 * cobertura de créditos, aqui só fica o registro no extrato).
 * Falha aqui não aborta a passada: o registro é best-effort.
 */
async function initializeCompanyBilling(
  admin: BillingAdminClient,
  company: BillingCompanyRow,
): Promise<void> {
  const periodEnd = addDaysIso(company.created_at, RENEWAL_CYCLE_DAYS);
  await updateCompanyBilling(admin, company.id, {
    billing_status: "active",
    current_cycle: 1,
    current_period_end: periodEnd,
    grace_period_end: null,
  });
  try {
    const { data: allocation } = await (admin as any)
      .from("reseller_credit_allocations")
      .select("credit_lot_id")
      .eq("company_id", company.id)
      .eq("unit_type", "matriz")
      .order("allocated_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (allocation?.credit_lot_id) {
      await (admin as any).from("reseller_credit_consumptions").upsert(
        {
          reseller_id: company.reseller_id,
          company_id: company.id,
          cycle_number: 1,
          lot_id: allocation.credit_lot_id,
        },
        { onConflict: "company_id,cycle_number", ignoreDuplicates: true },
      );
    }
  } catch {
    // Extrato incompleto é melhor que passada abortada: o débito do ciclo 1
    // já foi feito na cobertura; o registro pode ser refeito depois.
  }
}

/** Avança o ciclo após um débito confirmado (ou já debitado por outrem). */
async function advanceCycle(
  admin: BillingAdminClient,
  company: BillingCompanyRow,
  now: Date,
): Promise<void> {
  const previousPeriodEnd = company.current_period_end
    ? new Date(company.current_period_end)
    : now;
  await updateCompanyBilling(admin, company.id, {
    billing_status: "active",
    current_cycle: (company.current_cycle ?? 1) + 1,
    current_period_end: addDaysIso(previousPeriodEnd, RENEWAL_CYCLE_DAYS),
    grace_period_end: null,
  });
}

/**
 * Uma transição por empresa por passada. `now` é injetável (testes).
 * Não lança para erro de empresa — devolve o erro no resumo da passada.
 */
export async function processCompanyBilling(
  admin: BillingAdminClient,
  company: BillingCompanyRow,
  now: Date,
): Promise<CompanyTransition> {
  const status = company.billing_status ?? "active";
  const periodEnd = company.current_period_end
    ? new Date(company.current_period_end)
    : null;

  // Sem período: primeira passada após a vinculação — só inicializa.
  if (!periodEnd) {
    await initializeCompanyBilling(admin, company);
    return "initialized";
  }

  const nextCycle = (company.current_cycle ?? 1) + 1;

  if (status === "active") {
    if (periodEnd.getTime() > now.getTime()) return "skipped";
    const debit = await debitCycle(admin, company.id, nextCycle);
    if (debit.debited || debit.reason === "already_debited") {
      await advanceCycle(admin, company, now);
      return "renewed";
    }
    // Sem saldo: carência de 5 dias com o Wi-Fi funcionando.
    await updateCompanyBilling(admin, company.id, {
      billing_status: "past_due",
      grace_period_end: addDaysIso(now, GRACE_PERIOD_DAYS),
    });
    return "to_past_due";
  }

  if (status === "past_due") {
    // Saldo voltou? Renova antes de qualquer outra coisa.
    const debit = await debitCycle(admin, company.id, nextCycle);
    if (debit.debited || debit.reason === "already_debited") {
      await advanceCycle(admin, company, now);
      return "renewed";
    }
    const graceEnd = company.grace_period_end
      ? new Date(company.grace_period_end)
      : null;
    if (graceEnd && graceEnd.getTime() <= now.getTime()) {
      await updateCompanyBilling(admin, company.id, { billing_status: "suspended" });
      return "suspended";
    }
    return "still_past_due";
  }

  if (status === "suspended") {
    const debit = await debitCycle(admin, company.id, nextCycle);
    if (debit.debited || debit.reason === "already_debited") {
      await advanceCycle(admin, company, now);
      return "renewed";
    }
    return "still_suspended";
  }

  return "skipped";
}

function emptySummary(available: boolean, reason?: string): RenewalSummary {
  return {
    available,
    ...(reason ? { reason } : {}),
    processed: 0,
    initialized: 0,
    renewed: 0,
    toPastDue: 0,
    suspended: 0,
    stillPastDue: 0,
    stillSuspended: 0,
    errors: [],
  };
}

async function logTransitions(
  admin: BillingAdminClient,
  transitions: { company: BillingCompanyRow; transition: CompanyTransition }[],
): Promise<void> {
  const meaningful = transitions.filter((t) =>
    ["renewed", "to_past_due", "suspended"].includes(t.transition),
  );
  if (meaningful.length === 0) return;
  try {
    const resellerIds = [...new Set(meaningful.map((t) => t.company.reseller_id).filter(Boolean))];
    const { data: resellers } = await (admin as any)
      .from("resellers")
      .select("id, user_id")
      .in("id", resellerIds as string[]);
    const userByReseller = new Map(
      ((resellers ?? []) as { id: string; user_id: string | null }[]).map((r) => [r.id, r.user_id]),
    );
    for (const { company, transition } of meaningful) {
      const userId = company.reseller_id ? userByReseller.get(company.reseller_id) : null;
      if (!userId) continue;
      await logAdminAction(admin as unknown as Parameters<typeof logAdminAction>[0], {
        userId,
        action:
          transition === "renewed"
            ? "reseller.billing_renewed"
            : transition === "to_past_due"
              ? "reseller.billing_past_due"
              : "reseller.billing_suspended",
        companyId: company.id,
        details: {
          cycle: (company.current_cycle ?? 1) + 1,
          from_status: company.billing_status ?? "active",
        },
      });
    }
  } catch {
    // Trilha fail-open: nunca derruba a renovação.
  }
}

async function runRenewalOnCompanies(
  admin: BillingAdminClient,
  companies: BillingCompanyRow[],
  now: Date,
): Promise<RenewalSummary> {
  const summary = emptySummary(true);
  const transitions: { company: BillingCompanyRow; transition: CompanyTransition }[] = [];
  for (const company of companies) {
    try {
      const transition = await processCompanyBilling(admin, company, now);
      transitions.push({ company, transition });
      summary.processed += 1;
      if (transition === "initialized") summary.initialized += 1;
      else if (transition === "renewed") summary.renewed += 1;
      else if (transition === "to_past_due") summary.toPastDue += 1;
      else if (transition === "suspended") summary.suspended += 1;
      else if (transition === "still_past_due") summary.stillPastDue += 1;
      else if (transition === "still_suspended") summary.stillSuspended += 1;
    } catch (err) {
      const error = err as Error & { code?: string };
      if (error.code === "BILLING_SCHEMA_MISSING") {
        return emptySummary(false, "migration_not_applied");
      }
      summary.processed += 1;
      summary.errors.push(
        `${company.id}: ${error.message ?? "Falha ao processar a renovação."}`,
      );
    }
  }
  await logTransitions(admin, transitions);
  return summary;
}

async function fetchDueCompanies(
  admin: BillingAdminClient,
  resellerId?: string | null,
): Promise<{ companies: BillingCompanyRow[] | null; notApplied: boolean }> {
  let query = (admin as any)
    .from("companies")
    .select(BILLING_COMPANY_COLUMNS)
    .not("reseller_id", "is", null)
    .order("current_period_end", { ascending: true, nullsFirst: false });
  if (resellerId) query = query.eq("reseller_id", resellerId);
  const { data, error } = await query;
  if (error) {
    if (isMissingBillingSchema(error)) return { companies: null, notApplied: true };
    throw new Error(error.message ?? "Falha ao listar as empresas da revenda.");
  }
  return { companies: (data ?? []) as BillingCompanyRow[], notApplied: false };
}

/**
 * Passada completa do cron: todas as empresas vinculadas a revendas.
 * `now` é injetável (testes). No-op (`available: false`) sem a migration.
 */
export async function runResellerBillingRenewal(
  admin: BillingAdminClient,
  now: Date = new Date(),
): Promise<RenewalSummary> {
  const { companies, notApplied } = await fetchDueCompanies(admin);
  if (notApplied || !companies) return emptySummary(false, "migration_not_applied");
  return runRenewalOnCompanies(admin, companies, now);
}

/**
 * Renovação das empresas vencidas de UMA revenda, em ordem de vencimento
 * — usada pelo webhook PIX Asaas logo após confirmar um pedido de
 * créditos: a compra de créditos renova sozinha as empresas em carência
 * ou suspensas daquela revenda.
 */
export async function renewDueCompaniesForReseller(
  admin: BillingAdminClient,
  resellerId: string,
  now: Date = new Date(),
): Promise<RenewalSummary> {
  const { companies, notApplied } = await fetchDueCompanies(admin, resellerId);
  if (notApplied || !companies) return emptySummary(false, "migration_not_applied");
  const due = companies.filter((company) => {
    const status = company.billing_status ?? "active";
    if (status === "past_due" || status === "suspended") return true;
    const periodEnd = company.current_period_end
      ? new Date(company.current_period_end)
      : null;
    return periodEnd !== null && periodEnd.getTime() <= now.getTime();
  });
  return runRenewalOnCompanies(admin, due, now);
}

/**
 * 'Renovar agora' (botão da carteira): renova UMA empresa em carência ou
 * suspensa. Lança erro amigável em pt-BR quando não há saldo ou o ciclo
 * já está em dia — a tela mostra a mensagem, sem JSON cru.
 */
export async function renewResellerCompanyNow(
  admin: BillingAdminClient,
  input: { companyId: string; resellerId: string },
  now: Date = new Date(),
): Promise<{ renewed: boolean; nextPeriodEnd: string | null }> {
  const { data, error } = await (admin as any)
    .from("companies")
    .select(BILLING_COMPANY_COLUMNS)
    .eq("id", input.companyId)
    .maybeSingle();
  if (error) {
    if (isMissingBillingSchema(error)) {
      throw new Error("A renovação ainda não está disponível.");
    }
    throw new Error("Não foi possível carregar a empresa.");
  }
  const company = data as BillingCompanyRow | null;
  if (!company) throw new Error("Empresa não encontrada.");
  if (company.reseller_id !== input.resellerId) {
    throw new Error("Sem permissão para renovar esta empresa.");
  }
  const status = company.billing_status ?? "active";
  if (status !== "past_due" && status !== "suspended") {
    throw new Error("A empresa já está com o ciclo em dia.");
  }
  const nextCycle = (company.current_cycle ?? 1) + 1;
  const debit = await debitCycle(admin, company.id, nextCycle);
  if (!debit.debited && debit.reason !== "already_debited") {
    throw new Error(
      "Sem créditos disponíveis para renovar. Compre créditos via PIX e tente de novo.",
    );
  }
  const previousPeriodEnd = company.current_period_end
    ? new Date(company.current_period_end)
    : now;
  const nextPeriodEnd = addDaysIso(previousPeriodEnd, RENEWAL_CYCLE_DAYS);
  await updateCompanyBilling(admin, company.id, {
    billing_status: "active",
    current_cycle: nextCycle,
    current_period_end: nextPeriodEnd,
    grace_period_end: null,
  });
  return { renewed: true, nextPeriodEnd };
}
