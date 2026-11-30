import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  GRACE_PERIOD_DAYS,
  RENEWAL_CYCLE_DAYS,
  billingStatusLabel,
  canRenewNow,
} from "./reseller-billing.constants";
import { validateResellerBrandName } from "./reseller-brand.functions";

const read = (relativePath: string) =>
  readFileSync(resolve(process.cwd(), relativePath), "utf8");

const migration = read("supabase/migrations/20261130120000_reseller_billing_cycle.sql");
const renewalRoute = read("src/routes/api/public/reseller-billing-renewal.ts");
const webhook = read("src/routes/api/public/asaas-webhook-v2.ts");
const portalServer = read("src/lib/portal.server.ts");
const portalFunctions = read("src/lib/portal.functions.ts");
const portalPage = read("src/routes/portal.$slug.tsx");
const unifiFunctions = read("src/lib/unifi.functions.ts");
const unifiGuestPage = read("src/routes/guest/s/$site.tsx");
const revendasPage = read("src/routes/_authenticated/revendas.tsx");
const appShell = read("src/components/app/app-shell.tsx");
const vercelConfig = read("vercel.json");

/**
 * Trava as regras do Bloco 2 (renovação de créditos + carência +
 * carteira + white-label). Se alguém "simplificar" a trava de débito
 * duplicado, o bloqueio de portal ou o teto da logo, este teste quebra
 * antes do deploy.
 */
describe("reseller billing (Bloco 2)", () => {
  it("keeps the migration 100% idempotent (safe to run in the SQL Editor)", () => {
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS billing_status");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS current_cycle");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS current_period_end");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS grace_period_end");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS public.reseller_credit_consumptions");
    expect(migration).toContain("ALTER TABLE public.reseller_credit_consumptions ENABLE ROW LEVEL SECURITY");
    expect(migration).toContain("UNIQUE (company_id, cycle_number)");
    expect(migration).toContain("ON CONFLICT (company_id, cycle_number) DO NOTHING");
    expect(migration).toContain("created_at + interval '30 days'");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS brand_name");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS brand_logo_url");
  });

  it("routes the cycle debit through one RPC with a UNIQUE reservation", () => {
    expect(migration).toContain("reseller_debit_credit_for_cycle");
    expect(migration).toContain("ON CONFLICT (company_id, cycle_number) DO NOTHING");
    expect(migration).toContain("FOR UPDATE");
    expect(migration).toContain("already_debited");
    expect(migration).toContain("no_balance");
    expect(migration).toContain("GRANT EXECUTE ON FUNCTION public.reseller_debit_credit_for_cycle");
    expect(migration).toContain("TO service_role");
  });

  it("registers the initial cycle (1) with the same consumption record as renewals", () => {
    // Ativação de matriz (reseller_consume_credit_for_unit) escreve em
    // reseller_credit_consumptions com cycle_number 1 — o extrato fica
    // completo e o UNIQUE barra o débito duplicado do ciclo 1.
    const activation = migration.split(
      "CREATE OR REPLACE FUNCTION public.reseller_consume_credit_for_unit",
    )[1];
    expect(activation).toContain("INSERT INTO public.reseller_credit_consumptions");
    expect(activation).toContain("VALUES (p_reseller_id, p_company_id, 1, lot_row.id)");
    expect(activation).toContain("ON CONFLICT (company_id, cycle_number) DO NOTHING");
  });

  it("keeps the renewal cycle at 30 days with a 5-day grace period", () => {
    expect(RENEWAL_CYCLE_DAYS).toBe(30);
    expect(GRACE_PERIOD_DAYS).toBe(5);
    expect(billingStatusLabel("active")).toBe("Em dia");
    expect(billingStatusLabel("past_due")).toBe("Em carência");
    expect(billingStatusLabel("suspended")).toBe("Suspensa");
    expect(canRenewNow("active")).toBe(false);
    expect(canRenewNow("past_due")).toBe(true);
    expect(canRenewNow("suspended")).toBe(true);
  });

  it("protects the renewal cron route with Vercel's cron secret", () => {
    expect(renewalRoute).toContain('process.env["CRON_SECRET"]');
    expect(renewalRoute).toContain("Bearer ${cronSecret}");
    expect(renewalRoute).toContain("runResellerBillingRenewal");
    expect(renewalRoute).not.toContain("error.message");
  });

  it("schedules the renewal cron daily at 03:30 BRT (06:30 UTC)", () => {
    const config = JSON.parse(vercelConfig) as {
      crons: { path: string; schedule: string }[];
    };
    const renewal = config.crons.find(
      (cron) => cron.path === "/api/public/reseller-billing-renewal",
    );
    expect(renewal).toBeDefined();
    expect(renewal?.schedule).toBe("30 6 * * *");
  });

  it("renews due companies when a PIX credit purchase is confirmed", () => {
    expect(webhook).toContain("reseller_confirm_credit_order");
    expect(webhook).toContain("renewDueCompaniesForReseller");
    // A renovação é best-effort: um erro nela não derruba o webhook.
    expect(webhook).toContain("reseller billing renewal error");
  });

  it("blocks new check-ins on suspension in both portals, with a clear message", () => {
    expect(portalServer).toContain("isCompanyBillingSuspended");
    expect(portalServer).toContain('kind: "suspended"');
    expect(portalFunctions).toContain(
      "O Wi-Fi deste local está temporariamente suspenso. Fale com a equipe do estabelecimento.",
    );
    expect(portalPage).toContain("Wi-Fi temporariamente suspenso");
    expect(unifiFunctions).toContain('target.kind === "suspended"');
    expect(unifiFunctions).toContain("suspended: true");
    expect(unifiFunctions).toContain(
      "O Wi-Fi deste local está temporariamente suspenso. Fale com a equipe do estabelecimento.",
    );
    expect(unifiGuestPage).toContain("Wi-Fi temporariamente suspenso");
  });

  it("keeps the white-label rules: client logo on top, provider brand secondary", () => {
    expect(portalPage).toContain("Fornecido por");
    expect(appShell).toContain("Operado por");
    // O nome da marca tem teto de 80 caracteres.
    expect(() =>
      validateResellerBrandName({ brandName: "x".repeat(81) }),
    ).toThrow();
    expect(validateResellerBrandName({ brandName: "Alpha Wi-Fi" }).brandName).toBe(
      "Alpha Wi-Fi",
    );
  });

  it("uploads the reseller brand logo with the same 500 KB cap and immutable cache", () => {
    expect(revendasPage).toContain("MAX_BRAND_LOGO_BYTES");
    expect(revendasPage).toContain("public, max-age=31536000, immutable");
    expect(revendasPage).toContain("Carteira de clientes");
    expect(revendasPage).toContain("Extrato de créditos");
    expect(revendasPage).toContain("Renovar agora");
    expect(revendasPage).toContain("Sua marca");
  });
});
