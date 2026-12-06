/**
 * Caixa Extra v1 — server functions do painel (PR 1: fundação).
 *
 * - `getBranchPixConfig` / `saveBranchPixConfig`: seção "Recebimento Pix"
 *   por filial (ARQUITETURA.md §5.4 e §8.5). Salvar = validação ativa no PSP
 *   + cadastro/refresh do webhook (exceto LynxPix: sem webhook, venda só
 *   por polling — ordem do Gabriel, 05/12); nada é salvo como ativo sem validar.
 * - `createPaidPlan` / `updatePaidPlan` / `setPaidPlanActive`: editor de
 *   planos (§4.2). Desativar nunca afeta passes já vendidos (snapshot).
 * - `setPaidMode`: alterna manual/automático (§6.1) sem tocar em
 *   `hotspot_configs` — modo e agenda moram na config de PIX (§4.1).
 *
 * Segredos (ARQUITETURA.md §8.1, padrão `crypto.server.ts`): o token do PSP
 * e o token do webhook são cifrados com `encryptSecret()` antes de ir ao
 * banco e NUNCA voltam à UI — só `hasAccessToken` + `maskedAccessToken`.
 * A chave PIX é dado de pagamento e pode ser exibida; por isso ela é
 * gravada em claro (o adapter Asaas da plataforma cifra a dele, mas aqui
 * o tipo público expõe `pixKey` e a arquitetura §4.1 a classifica como
 * exibível).
 *
 * As tabelas (`branch_pix_configs`, `wifi_paid_plans`) e os tipos gerados
 * chegam na migration da PR 1 (outra frente); por isso os acessos usam
 * `(supabaseAdmin as any).from(...)` e tipos locais abaixo.
 *
 * O módulo `@/lib/pix-psp` (adaptadores Asaas/Mercado Pago) é a outra
 * frente da PR 1: daqui só se usam `getPixPspAdapter`, `pixPassWebhookUrl`,
 * `validateCredentials` e `ensureWebhook`.
 */
// Import separado do bloco principal do pix-psp (mesmo módulo, outra
// linha) para o diff desta frente não tocar na linha do webhook.
import { lynxPixModeFromKey } from "@/lib/pix-psp";
import { createServerFn } from "@tanstack/react-start";
import { randomBytes } from "node:crypto";
import { z } from "zod";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  summarizeCaixaExtraOverview,
  type CaixaExtraOverviewRow,
  type CaixaExtraOverviewTotals,
} from "@/lib/caixa-extra-overview";
import {
  summarizeCaixaExtraSalesReport,
  type CaixaExtraReport,
} from "@/lib/caixa-extra-report";
import { decryptSecret, encryptSecret, maskStoredSecret } from "@/lib/crypto.server";
import { getBranchDisplayName, getCompanyDisplayName } from "@/lib/name-utils";
import { getPixPspAdapter, pixPassWebhookUrl, pixPspShortLabel, type PixPspProvider } from "@/lib/pix-psp";
import { DEFAULT_PAID_PLANS } from "@/lib/pix-default-plans";
import {
  assertPlanAmountForBranch,
  findPixPassByTxid,
  findStuckPendingPixPasses,
  isValidPixTxid,
  verifyAndSettlePixPass,
  type StuckPendingPixPass,
} from "@/lib/pix-pass.server";
import {
  interpretPixSettleHealth,
  type PixSettleHealth,
  type PixSettleHealthRaw,
} from "@/lib/pix-settle-health";

const targetSchema = z.object({
  kind: z.enum(["company", "branch"]),
  targetId: z.string().uuid(),
});

/**
 * Validação com mensagem leiga. O `.parse()` do Zod lança um ZodError cuja
 * `message` é o JSON cru das issues — e esse JSON vazava para o toast da
 * tela ("esses erros não podem aparecer"). Aqui o erro vira um `Error`
 * comum com SOMENTE a mensagem da primeira issue, nunca o JSON, nunca
 * `origin`/`code`/`path`/`minimum`.
 */
export function parseOrFriendlyError<T extends z.ZodTypeAny>(
  schema: T,
  data: unknown,
): z.infer<T> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const firstMessage = result.error.issues[0]?.message?.trim();
  throw new Error(firstMessage || "Dados inválidos. Confira os campos e tente de novo.");
}

type Scope = {
  companyId: string;
  branchId: string | null;
  role: "adm" | "matriz" | "filial" | "revenda";
};

type UserRoleRow = {
  role: Scope["role"];
  company_id: string | null;
  branch_id: string | null;
  reseller_id: string | null;
};

const ROLE_PRIORITY = ["adm", "matriz", "filial", "revenda"] as const;

/**
 * Escopo de acesso do painel (mesmo padrão de `hotspot-config.functions.ts`,
 * adaptado): adm pode tudo; matriz só a própria company; filial só a própria
 * branch; revenda só empresas/filiais do próprio reseller_id.
 */
async function resolveScope(userId: string, target: z.infer<typeof targetSchema>): Promise<Scope> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  let companyId = target.targetId;
  let branchId: string | null = null;
  let targetResellerId: string | null = null;

  if (target.kind === "company") {
    const { data: company, error } = await supabaseAdmin
      .from("companies")
      .select("id, reseller_id")
      .eq("id", target.targetId)
      .maybeSingle();
    if (error || !company) throw new Error("Matriz não encontrada.");
    targetResellerId = company.reseller_id;
  } else {
    const { data: branch, error } = await supabaseAdmin
      .from("branches")
      .select("id, company_id, reseller_id")
      .eq("id", target.targetId)
      .maybeSingle();
    if (error || !branch) throw new Error("Filial não encontrada.");
    companyId = branch.company_id;
    branchId = branch.id;
    targetResellerId = branch.reseller_id;
    if (!targetResellerId) {
      const { data: company } = await supabaseAdmin
        .from("companies")
        .select("reseller_id")
        .eq("id", branch.company_id)
        .maybeSingle();
      targetResellerId = company?.reseller_id ?? null;
    }
  }

  const { data: roles, error: rolesError } = await supabaseAdmin
    .from("user_roles")
    .select("role, company_id, branch_id, reseller_id")
    .eq("user_id", userId);
  if (rolesError) throw new Error("Não foi possível validar as permissões.");

  const primaryRole = ([...(roles ?? [])] as UserRoleRow[]).sort(
    (a, b) => ROLE_PRIORITY.indexOf(a.role) - ROLE_PRIORITY.indexOf(b.role),
  )[0];

  if (!primaryRole) throw new Error("Usuário sem perfil de acesso configurado.");

  const allowed =
    primaryRole.role === "adm" ||
    (primaryRole.role === "matriz" && primaryRole.company_id === companyId) ||
    (primaryRole.role === "filial" && primaryRole.branch_id === branchId) ||
    (primaryRole.role === "revenda" &&
      Boolean(primaryRole.reseller_id) &&
      primaryRole.reseller_id === targetResellerId);

  if (!allowed) {
    throw new Error("Sem permissão para acessar o Caixa Extra desta unidade.");
  }

  return { companyId, branchId, role: primaryRole.role };
}

/**
 * As tabelas do Caixa Extra têm `branch_id` NOT NULL (1 linha por filial):
 * escrita sem filial não tem onde gravar. A leitura com `kind: "company"`
 * devolve vazio (sem config = sem Caixa Extra); a escrita exige a filial.
 */
function requireBranchId(scope: Scope): string {
  if (!scope.branchId) {
    throw new Error("Escolha uma filial para configurar o Recebimento Pix.");
  }
  return scope.branchId;
}

function assertCanSavePixConfig(scope: Scope) {
  if (scope.role === "filial") {
    throw new Error("A configuração de recebimento é definida pela Matriz.");
  }
}

function assertCanManagePlans(scope: Scope) {
  if (scope.role === "filial") {
    throw new Error("Os planos são definidos pela Matriz.");
  }
}

/** Erro de tabela ausente (mesmo padrão de `asaas-integration.functions.ts`). */
function isMissingCaixaExtraTable(error: unknown): boolean {
  const source =
    error && typeof error === "object"
      ? [
          (error as { message?: unknown }).message,
          (error as { details?: unknown }).details,
          (error as { hint?: unknown }).hint,
          (error as { code?: unknown }).code,
          JSON.stringify(error),
        ]
          .filter(Boolean)
          .join(" ")
      : String(error || "");

  const message = source.toLowerCase();
  const mentionsTable =
    message.includes("branch_pix_configs") ||
    message.includes("wifi_paid_plans") ||
    message.includes("wifi_paid_passes") ||
    message.includes("wifi_paid_charges");
  return (
    message.includes("42p01") ||
    message.includes("pgrst205") ||
    (mentionsTable &&
      (message.includes("schema cache") ||
        message.includes("does not exist") ||
        message.includes("could not find the table")))
  );
}

function missingTableError(): Error {
  return new Error(
    "A estrutura do Caixa Extra ainda não foi aplicada no banco. Publique/aplique as migrations do projeto e tente novamente.",
  );
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  const message = String((error as { message?: unknown }).message ?? "").toLowerCase();
  return code === "23505" || message.includes("duplicate key");
}

/** Timeout da validação ativa (§8.5: 15 s, server-side, síncrona). */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function assertValidTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error("Fuso horário inválido.");
  }
}

// ---------------------------------------------------------------------------
// Tipos públicos (sem segredos)
// ---------------------------------------------------------------------------

export type BranchPixConfigPublic = {
  id: string;
  provider: PixPspProvider;
  pixKey: string | null;
  pixKeyType: string | null;
  pixKeyHolder: string | null;
  status: string;
  lastValidatedAt: string | null;
  lastError: string | null;
  manualOverride: boolean;
  autoSchedule: Record<string, { open: string; close: string }> | null;
  timezone: string;
  graceCircuitBreakerPerHour: number;
  graceBackoffThreshold: number;
  webhookUrl: string;
  webhookId: string | null;
  hasAccessToken: boolean;
  maskedAccessToken: string | null;
  manualWebhookUrl?: string | null;
  /** O dono já colou o segredo do webhook LynxPix (whsec_…) — só lynxpix. */
  hasLynxWebhookSecret?: boolean;
  /**
   * Ambiente da chave LynxPix ("test" | "live") — só para lynxpix.
   * Não há coluna no banco: é derivado do prefixo da chave
   * (lynx_test_… / lynx_live_…) a cada leitura, e confirmado pela
   * sonda GET /v1/store no salvamento. Nulo quando desconhecido.
   */
  pixMode?: "test" | "live" | null;
};

export type PaidPlanPublic = {
  id: string;
  name: string;
  durationMinutes: number;
  amountCents: number;
  downloadKbps: number | null;
  uploadKbps: number | null;
  isActive: boolean;
};

export type BranchPixConfigRow = {
  id: string;
  company_id: string;
  branch_id: string;
  // NULL = PSP ainda não escolhido: a linha nasce em `pending` quando o
  // dono monta a oferta (modo/horário) antes de configurar o Recebimento
  // Pix. Nunca um PSP falso.
  psp_provider: string | null;
  access_token_encrypted: string | null;
  /** Segredo do webhook LynxPix (whsec_…) colado pelo dono (Fase 1, A6). */
  lynxpix_webhook_secret_encrypted: string | null;
  pix_key: string | null;
  pix_key_type: string | null;
  pix_key_holder: string | null;
  webhook_id: string | null;
  webhook_url: string | null;
  status: string;
  last_validated_at: string | null;
  last_error: string | null;
  manual_override: boolean;
  auto_schedule: unknown;
  timezone: string | null;
  grace_circuit_breaker_per_hour: number | null;
  grace_backoff_threshold: number | null;
};

export type PaidPlanRow = {
  id: string;
  company_id: string;
  branch_id: string;
  name: string;
  duration_minutes: number;
  amount_cents: number;
  download_kbps: number | null;
  upload_kbps: number | null;
  is_active: boolean;
};

const PIX_CONFIG_COLUMNS =
  "id, company_id, branch_id, psp_provider, access_token_encrypted, lynxpix_webhook_secret_encrypted, pix_key, pix_key_type, pix_key_holder, webhook_id, webhook_url, status, last_validated_at, last_error, manual_override, auto_schedule, timezone, grace_circuit_breaker_per_hour, grace_backoff_threshold";

const PLAN_COLUMNS =
  "id, company_id, branch_id, name, duration_minutes, amount_cents, download_kbps, upload_kbps, is_active";

function toPublicConfig(
  row: BranchPixConfigRow | null,
  manualWebhookUrl?: string | null,
  pixMode?: "test" | "live" | null,
): BranchPixConfigPublic | null {
  if (!row) return null;
  const provider: PixPspProvider =
    row.psp_provider === "mercadopago" ||
    row.psp_provider === "efi" ||
    row.psp_provider === "lynxpix"
      ? row.psp_provider
      : "asaas";
  const webhookUrl = row.webhook_url ?? "";
  // Mercado Pago com cadastro manual pendente: a UI precisa da URL
  // para colar. A LynxPix não usa webhook (venda só por polling).
  const pendingManualUrl =
    provider === "mercadopago" && row.status === "pending" && !row.webhook_id
      ? webhookUrl || null
      : null;
  const autoSchedule =
    row.auto_schedule && typeof row.auto_schedule === "object" && !Array.isArray(row.auto_schedule)
      ? (row.auto_schedule as BranchPixConfigPublic["autoSchedule"])
      : null;
  return {
    id: row.id,
    provider,
    pixKey: row.pix_key,
    pixKeyType: row.pix_key_type,
    pixKeyHolder: row.pix_key_holder,
    status: row.status,
    lastValidatedAt: row.last_validated_at,
    lastError: row.last_error,
    manualOverride: row.manual_override,
    autoSchedule,
    timezone: row.timezone || "America/Sao_Paulo",
    graceCircuitBreakerPerHour:
      typeof row.grace_circuit_breaker_per_hour === "number"
        ? row.grace_circuit_breaker_per_hour
        : 25,
    graceBackoffThreshold:
      typeof row.grace_backoff_threshold === "number" ? row.grace_backoff_threshold : 5,
    webhookUrl,
    webhookId: row.webhook_id,
    hasAccessToken: Boolean(row.access_token_encrypted),
    maskedAccessToken: maskStoredSecret(row.access_token_encrypted),
    manualWebhookUrl: manualWebhookUrl ?? pendingManualUrl,
    hasLynxWebhookSecret: Boolean(row.lynxpix_webhook_secret_encrypted),
    pixMode: pixMode ?? null,
  };
}

function toPublicPlan(row: PaidPlanRow): PaidPlanPublic {
  return {
    id: row.id,
    name: row.name,
    durationMinutes: row.duration_minutes,
    amountCents: row.amount_cents,
    downloadKbps: row.download_kbps,
    uploadKbps: row.upload_kbps,
    isActive: row.is_active,
  };
}

// ---------------------------------------------------------------------------
// Validadores
// ---------------------------------------------------------------------------

const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Horário inválido. Use HH:MM.");

const dayWindowSchema = z.object({ open: timeSchema, close: timeSchema });

const autoScheduleSchema = z.object({
  mon: dayWindowSchema.optional(),
  tue: dayWindowSchema.optional(),
  wed: dayWindowSchema.optional(),
  thu: dayWindowSchema.optional(),
  fri: dayWindowSchema.optional(),
  sat: dayWindowSchema.optional(),
  sun: dayWindowSchema.optional(),
});

export const savePixConfigSchema = targetSchema.extend({
  provider: z.enum(["asaas", "mercadopago", "lynxpix"]),
  pixKey: z.string().trim().min(1, "Informe a chave Pix.").max(120),
  pixKeyType: z.enum(["cpf", "cnpj", "email", "phone", "random"]),
  pixKeyHolder: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((value) => value || null),
  // Vazio/ausente = preservar o token cifrado já salvo (nunca apagar).
  // Quando informado, precisa ter ao menos 10 caracteres.
  accessToken: z
    .string()
    .trim()
    .max(500)
    .optional()
    .transform((value) => value || null)
    .refine(
      (value) => value === null || value.length >= 10,
      "O token de acesso parece incompleto.",
    ),
  // Fase 1 (A6): segredo do webhook da LynxPix (whsec_…), colado pelo
  // dono depois de criar o webhook no painel da LynxPix. Vazio/ausente =
  // preservar o cifrado já salvo (nunca apagar). Só vale para lynxpix.
  lynxWebhookSecret: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((value) => value || null)
    .refine(
      (value) => value === null || value.startsWith("whsec_"),
      "O segredo do webhook LynxPix começa com whsec_.",
    ),
  manualOverride: z.boolean(),
  autoSchedule: autoScheduleSchema.optional(),
  timezone: z.string().trim().min(1).max(80).default("America/Sao_Paulo"),
  graceCircuitBreakerPerHour: z.number().int().min(5).max(100).default(25),
  graceBackoffThreshold: z.number().int().min(1).max(20).default(5),
});

const planFieldsSchema = {
  name: z.string().trim().min(1, "Informe o nome do plano.").max(80),
  durationMinutes: z.number().int().min(5).max(1440),
  amountCents: z.number().int().gt(0, "O valor precisa ser maior que zero."),
  downloadKbps: z
    .number()
    .int()
    .min(64)
    .max(1000000)
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  uploadKbps: z
    .number()
    .int()
    .min(64)
    .max(1000000)
    .nullable()
    .optional()
    .transform((value) => value ?? null),
};

export const createPlanSchema = targetSchema.extend(planFieldsSchema);

const updatePlanSchema = targetSchema
  .extend({ planId: z.string().uuid() })
  .extend(planFieldsSchema);

const setPlanActiveSchema = targetSchema.extend({
  planId: z.string().uuid(),
  isActive: z.boolean(),
});

const setPaidModeSchema = targetSchema.extend({
  manualOverride: z.boolean(),
  // undefined = manter; null = limpar a agenda.
  autoSchedule: autoScheduleSchema.nullable().optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
});

// ---------------------------------------------------------------------------
// Consultas internas
// ---------------------------------------------------------------------------

async function findPixConfig(admin: any, scope: Scope): Promise<BranchPixConfigRow | null> {
  let query = admin
    .from("branch_pix_configs")
    .select(PIX_CONFIG_COLUMNS)
    .eq("company_id", scope.companyId);
  query = scope.branchId ? query.eq("branch_id", scope.branchId) : query.is("branch_id", null);
  const { data, error } = await query.maybeSingle();
  if (error) {
    if (isMissingCaixaExtraTable(error)) throw missingTableError();
    throw new Error("Não foi possível localizar a configuração atual.");
  }
  return (data as BranchPixConfigRow | null) ?? null;
}

/** Registra a falha na linha existente (§8.5: `last_error` registrado). */
async function markPixConfigError(
  admin: any,
  existing: BranchPixConfigRow | null,
  message: string,
): Promise<void> {
  if (!existing) return;
  await admin
    .from("branch_pix_configs")
    .update({ status: "error", last_error: message, updated_at: new Date().toISOString() })
    .eq("id", existing.id);
}

async function findPlanInScope(
  admin: any,
  scope: Scope,
  planId: string,
): Promise<PaidPlanRow | null> {
  const { data, error } = await admin
    .from("wifi_paid_plans")
    .select(PLAN_COLUMNS)
    .eq("id", planId)
    .eq("company_id", scope.companyId)
    .eq("branch_id", scope.branchId as string)
    .maybeSingle();
  if (error) {
    if (isMissingCaixaExtraTable(error)) throw missingTableError();
    throw new Error("Não foi possível localizar o plano.");
  }
  return (data as PaidPlanRow | null) ?? null;
}

async function findActivePlanByName(
  admin: any,
  scope: Scope,
  name: string,
  excludeId: string | null,
): Promise<{ id: string } | null> {
  let query = admin
    .from("wifi_paid_plans")
    .select("id")
    .eq("company_id", scope.companyId)
    .eq("branch_id", scope.branchId as string)
    .eq("name", name)
    .eq("is_active", true);
  if (excludeId) query = query.neq("id", excludeId);
  const { data, error } = await query.maybeSingle();
  if (error) {
    if (isMissingCaixaExtraTable(error)) throw missingTableError();
    throw new Error("Não foi possível verificar os planos existentes.");
  }
  return (data as { id: string } | null) ?? null;
}

function assertNoActivePlanWithName(duplicate: { id: string } | null) {
  if (duplicate) {
    throw new Error("Já existe um plano ativo com esse nome.");
  }
}

// ---------------------------------------------------------------------------
// Recebimento Pix
// ---------------------------------------------------------------------------

export const getBranchPixConfig = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => parseOrFriendlyError(targetSchema, data))
  .handler(async ({ data, context }) => {
    const scope = await resolveScope(context.userId, data);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;

    let configQuery = admin
      .from("branch_pix_configs")
      .select(PIX_CONFIG_COLUMNS)
      .eq("company_id", scope.companyId);
    configQuery = scope.branchId
      ? configQuery.eq("branch_id", scope.branchId)
      : configQuery.is("branch_id", null);
    const { data: config, error: configError } = await configQuery.maybeSingle();
    if (configError) {
      if (isMissingCaixaExtraTable(configError)) {
        return { config: null, plans: [], migrationRequired: true };
      }
      throw new Error("Não foi possível carregar a configuração de recebimento.");
    }

    let plansQuery = admin
      .from("wifi_paid_plans")
      .select(PLAN_COLUMNS)
      .eq("company_id", scope.companyId);
    plansQuery = scope.branchId
      ? plansQuery.eq("branch_id", scope.branchId)
      : plansQuery.is("branch_id", null);
    const { data: plans, error: plansError } = await plansQuery.order("amount_cents", {
      ascending: true,
    });
    if (plansError) {
      if (isMissingCaixaExtraTable(plansError)) {
        return { config: null, plans: [], migrationRequired: true };
      }
      throw new Error("Não foi possível carregar os planos pagos.");
    }

    return {
      config: toPublicConfig(
        (config as BranchPixConfigRow | null) ?? null,
        undefined,
        // LynxPix: o modo (teste/produção) é derivado do prefixo da
        // chave guardada — não há coluna no banco para ele.
        (() => {
          const row = config as BranchPixConfigRow | null;
          if (!row || row.psp_provider !== "lynxpix" || !row.access_token_encrypted) {
            return null;
          }
          try {
            return lynxPixModeFromKey(decryptSecret(row.access_token_encrypted) as string | null);
          } catch {
            return null;
          }
        })(),
      ),
      plans: ((plans as PaidPlanRow[] | null) ?? []).map(toPublicPlan),
    };
  });

/**
 * Fase 0 (auditoria C1): chave de testes da LynxPix valida, mas não recebe
 * PIX de verdade — salvar como ativa venderia QRs impagáveis. A recusa é
 * aqui, no salvamento, sem tocar na config já salva (a anterior continua
 * valendo). A venda também é travada na criação (pix-pass.create.ts) para
 * configs salvas antes desta trava.
 */
export function assertLynxPixProductionMode(
  provider: string,
  mode: "test" | "live" | null,
): void {
  if (provider === "lynxpix" && mode === "test") {
    throw new Error(
      "Essa chave da LynxPix é de testes — ela não recebe PIX de verdade. Cole a chave de produção (lynx_live_…) para vender.",
    );
  }
}

/**
 * Mesma guarda da LynxPix (C1), para o Mercado Pago: token de testes
 * (`TEST-…`) valida na API, mas não recebe PIX de verdade — salvar como
 * ativo venderia QRs impagáveis. A recusa é aqui, no salvamento e na
 * ativação manual, sem tocar na config já salva.
 */
export function assertMercadoPagoProductionMode(provider: string, accessToken: string): void {
  if (provider === "mercadopago" && accessToken.trim().startsWith("TEST-")) {
    throw new Error(
      "Essa chave do Mercado Pago é de testes — ela não recebe PIX de verdade. Cole a chave de produção (começa com APP_USR-…) para vender.",
    );
  }
}

function onlyDigits(value: string | null | undefined): string {
  return String(value ?? "").replace(/\D/g, "");
}

/**
 * Asaas sem documento da empresa: o cliente Asaas da cobrança é a EMPRESA
 * (documento da filial, ou da empresa quando a filial não tem um próprio)
 * — sem ele, `createPixCharge` lança `missingCompanyDocument` e o QR nem
 * é gerado. Uma config Asaas pode estar `active` e falhar na 1ª venda.
 * A recusa é aqui, no salvamento, dizendo qual documento falta e onde
 * cadastrar.
 */
export async function assertAsaasCompanyDocument(admin: any, scope: Scope): Promise<void> {
  const { data: branch } = await admin
    .from("branches")
    .select("document")
    .eq("id", scope.branchId)
    .maybeSingle();
  let document = (branch as { document?: string | null } | null)?.document ?? null;
  if (!onlyDigits(document)) {
    const { data: company } = await admin
      .from("companies")
      .select("document")
      .eq("id", scope.companyId)
      .maybeSingle();
    document = (company as { document?: string | null } | null)?.document ?? null;
  }
  if (!onlyDigits(document)) {
    throw new Error(
      "Falta o documento da empresa (CPF ou CNPJ) para gerar o PIX com o Asaas. Cadastre o documento no cadastro da empresa ou da filial e salve o recebimento de novo.",
    );
  }
}

/** Janela de baixa em horas — espelho de PIX_PASS_SETTLE_WINDOW_HOURS
 * (`pix-pass.server.ts`): a troca de PSP só é bloqueada pelos passes que
 * a baixa ainda pode confirmar. Manter os dois iguais. O espelho existe
 * porque este guarda é função comum exportada do `.functions.ts` e não
 * pode importar a constante `.server` (o build do cliente quebra). */
const PIX_PASS_SETTLE_WINDOW_HOURS_MIRROR = 24;

/**
 * Troca de PSP com vendas aguardando confirmação: a baixa do PSP antigo
 * morre em `config_unavailable` (o token atual é do PSP novo) e o
 * pagamento pago nunca confirma — expira em 24 h sem baixar, sem alerta.
 * A troca é bloqueada enquanto houver passes `pending` do PSP antigo na
 * janela de baixa. Config antiga já inativa/sem token não trava: a troca
 * é a saída, não o problema (esses passes já estão órfãos e o relatório
 * mostra o alerta).
 */
export async function assertNoPendingPassesOnPspSwitch(
  admin: any,
  scope: Scope,
  existing: { psp_provider: PixPspProvider | string | null; status: string } | null,
  newProvider: PixPspProvider,
): Promise<void> {
  if (!existing || existing.psp_provider === newProvider) return;
  if (existing.status !== "active") return;
  const since = new Date(
    Date.now() - PIX_PASS_SETTLE_WINDOW_HOURS_MIRROR * 60 * 60 * 1000,
  ).toISOString();
  const { data, error } = await admin
    .from("wifi_paid_passes")
    .select("id")
    .eq("branch_id", scope.branchId)
    .eq("status", "pending")
    .eq("psp_provider", existing.psp_provider)
    .gte("created_at", since)
    .limit(100);
  if (error) {
    // Sem a tabela, não há passes — nada a bloquear. Outro erro de
    // leitura não pode órfã vendas em silêncio: trava com mensagem leiga.
    if (isMissingCaixaExtraTable(error)) return;
    throw new Error(
      "Não foi possível verificar as vendas aguardando confirmação. Tente de novo.",
    );
  }
  const count = Array.isArray(data) ? data.length : 0;
  if (count === 0) return;
  const label = pixPspShortLabel(existing.psp_provider);
  throw new Error(
    `Ainda há ${count} ${count === 1 ? "venda aguardando" : "vendas aguardando"} confirmação no ${label}. Trocar o recebimento agora deixaria esse pagamento sem confirmar — o dinheiro entraria no banco, mas o Wi-Fi não liberaria. Aguarde a confirmação ou a expiração e tente de novo.`,
  );
}

export const saveBranchPixConfig = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => parseOrFriendlyError(savePixConfigSchema, data))
  .handler(async ({ data, context }) => {
    const scope = await resolveScope(context.userId, data);
    assertCanSavePixConfig(scope);
    requireBranchId(scope);
    assertValidTimezone(data.timezone);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;

    const existing = await findPixConfig(admin, scope);

    // Troca de PSP com vendas aguardando: a baixa do PSP antigo morre
    // (config_unavailable) e o pagamento pago nunca confirma.
    await assertNoPendingPassesOnPspSwitch(admin, scope, existing, data.provider);

    // Token novo vazio/ausente + config existente = preservar o cifrado.
    let effectiveToken: string | null = data.accessToken;
    if (!effectiveToken && existing?.access_token_encrypted) {
      try {
        effectiveToken = decryptSecret(existing.access_token_encrypted) as string | null;
      } catch {
        throw new Error("Não foi possível ler o token salvo. Informe o token atual novamente.");
      }
    }
    if (!effectiveToken) {
      throw new Error("Informe o token de acesso do PSP.");
    }

    // Asaas sem documento da empresa: o QR nem seria gerado na 1ª venda.
    if (data.provider === "asaas") {
      await assertAsaasCompanyDocument(admin, scope);
    }

    // Validação ativa OBRIGATÓRIA (§8.5, timeout 15 s). Falha em qualquer
    // passo → nada é salvo como ativo.
    const adapter = getPixPspAdapter(data.provider);
    let validation: { ok: true; mode?: "test" | "live" } | { ok: false; error: string };
    try {
      validation = await withTimeout(
        adapter.validateCredentials({ accessToken: effectiveToken, pixKey: data.pixKey }),
        15_000,
        "Não consegui validar agora — tente de novo em instantes.",
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Não consegui validar agora — tente de novo em instantes.";
      await markPixConfigError(admin, existing, message).catch(() => undefined);
      throw new Error(message);
    }
    if (!validation || validation.ok === false) {
      const message =
        (validation as { error?: string } | null)?.error?.trim() ||
        "Não consegui validar as credenciais do PSP. Confira o token e a chave Pix.";
      await markPixConfigError(admin, existing, message).catch(() => undefined);
      throw new Error(message);
    }
    // Modo do ambiente (LynxPix: "test" | "live", confirmado pela sonda
    // GET /v1/store ou pelo prefixo da chave) — registrado na resposta
    // para a tela exibir; não há coluna no banco para ele.
    const validationMode: "test" | "live" | null =
      validation.mode ?? lynxPixModeFromKey(effectiveToken);

    // Fase 0 (auditoria C1): chave de testes não vende. Recusa sem
    // marcar erro na config existente (ela continua valendo).
    assertLynxPixProductionMode(data.provider, validationMode);
    // Mesma guarda para o Mercado Pago: token TEST- valida, mas não vende.
    assertMercadoPagoProductionMode(data.provider, effectiveToken);

    // Webhook: token novo a cada salvamento (32 bytes hex). A URL pública é
    // a da rota real (`/api/public/pix-pass-webhook/<provider>/<branchId>`,
    // helper do pix-psp, mesmo padrão de resolveSiteUrl, com fallback
    // para o domínio de produção). A filial já foi exigida acima
    // (`requireBranchId`), então o branchId existe aqui.
    const webhookToken = randomBytes(32).toString("hex");
    const webhookUrl = pixPassWebhookUrl(data.provider, scope.branchId as string);

    let webhookId: string | null = existing?.webhook_id ?? null;
    let manualWebhookUrl: string | null = null;
    let status: "active" | "pending" = "active";
    if (data.provider === "lynxpix") {
      // LynxPix: sem webhook (ordem do Gabriel, 05/12) — a venda é só
      // polling e a LynxPix não tem cadastro de webhook via API. Nada
      // é chamado aqui e nada trava o salvamento por causa de webhook.
      webhookId = null;
    } else {
      try {
        const result = await withTimeout(
          adapter.ensureWebhook({
            accessToken: effectiveToken,
            webhookUrl,
            webhookToken,
            existingWebhookId: existing?.webhook_id ?? null,
          }),
          15_000,
          "Não consegui cadastrar o aviso automático de pagamento. Tente de novo.",
        );
        webhookId = result?.webhookId ?? null;
        if (result?.manualUrl) {
          // Mercado Pago sem cadastro via API: a venda por polling
          // continua funcionando; a UI exibe a URL para colar no painel do PSP.
          manualWebhookUrl = result.manualUrl;
          status = "pending";
        }
      } catch (error) {
        if (data.provider === "mercadopago") {
          webhookId = null;
          manualWebhookUrl = webhookUrl;
          status = "pending";
        } else {
          const message =
            error instanceof Error
              ? error.message
              : "Não consegui cadastrar o aviso automático de pagamento. Tente de novo.";
          await markPixConfigError(admin, existing, message).catch(() => undefined);
          throw new Error(message);
        }
      }
    }

    // Segredos cifrados em repouso; sem a chave, `encryptSecret` falha de
    // forma explícita em vez de gravar o segredo em claro.
    let accessTokenEncrypted: string | null;
    let webhookTokenEncrypted: string | null;
    // Fase 1 (A6): o segredo do webhook LynxPix é cifrado junto; vazio =
    // preservar o já salvo (nunca apagar). Para outros PSPs, o campo não
    // é usado — o valor existente é mantido.
    let lynxWebhookSecretEncrypted: string | null =
      existing?.lynxpix_webhook_secret_encrypted ?? null;
    try {
      accessTokenEncrypted = encryptSecret(effectiveToken) as string;
      webhookTokenEncrypted = encryptSecret(webhookToken) as string;
      if (data.provider === "lynxpix" && data.lynxWebhookSecret) {
        lynxWebhookSecretEncrypted = encryptSecret(data.lynxWebhookSecret) as string;
      }
    } catch {
      throw new Error(
        "Não foi possível proteger o token. Configure a chave de cifragem do servidor (APP_ENCRYPTION_KEY) e tente novamente.",
      );
    }

    const now = new Date().toISOString();
    const record = {
      company_id: scope.companyId,
      branch_id: scope.branchId,
      psp_provider: data.provider,
      access_token_encrypted: accessTokenEncrypted,
      pix_key: data.pixKey,
      pix_key_type: data.pixKeyType,
      pix_key_holder: data.pixKeyHolder,
      webhook_id: webhookId,
      webhook_url: webhookUrl,
      webhook_token_encrypted: webhookTokenEncrypted,
      lynxpix_webhook_secret_encrypted: lynxWebhookSecretEncrypted,
      status,
      last_validated_at: now,
      last_error: null,
      manual_override: data.manualOverride,
      auto_schedule: data.autoSchedule ?? null,
      timezone: data.timezone,
      grace_circuit_breaker_per_hour: data.graceCircuitBreakerPerHour,
      grace_backoff_threshold: data.graceBackoffThreshold,
      updated_at: now,
    };

    // Upsert por (company_id, branch_id). O padrão da casa (hotspot-config)
    // é localizar-antes-de-escrever em vez de `ON CONFLICT`: funciona com
    // ou sem o índice único e devolve a linha salva para a resposta.
    let saved: BranchPixConfigRow;
    if (existing) {
      const { data: updated, error } = await admin
        .from("branch_pix_configs")
        .update(record)
        .eq("id", existing.id)
        .select(PIX_CONFIG_COLUMNS)
        .single();
      if (error || !updated) {
        if (isMissingCaixaExtraTable(error)) throw missingTableError();
        throw new Error("Não foi possível salvar a configuração de recebimento.");
      }
      saved = updated as BranchPixConfigRow;
    } else {
      const { data: inserted, error } = await admin
        .from("branch_pix_configs")
        .insert(record)
        .select(PIX_CONFIG_COLUMNS)
        .single();
      if (error || !inserted) {
        if (isMissingCaixaExtraTable(error)) throw missingTableError();
        throw new Error("Não foi possível salvar a configuração de recebimento.");
      }
      saved = inserted as BranchPixConfigRow;
    }

    // Primeira configuração do Pix na filial: nasce com os planos padrão
    // (só quando ainda não há nenhum plano; best-effort, nunca derruba
    // o salvamento).
    await seedDefaultPaidPlansBestEffort(admin, scope);

    return {
      success: true,
      config: toPublicConfig(saved, manualWebhookUrl, validationMode),
      manualWebhookUrl,
    };
  });

// ---------------------------------------------------------------------------
// Ativação manual do Mercado Pago (Fase 0, auditoria C2)
// ---------------------------------------------------------------------------

/**
 * O cadastro automático do webhook do Mercado Pago falha com frequência
 * (escopo do token) e a config fica `pending` para sempre — não existe
 * ativação no código. O dono cola a URL do webhook à mão no painel do
 * Mercado Pago e confirma aqui: revalida as credenciais (sem cadastrar
 * webhook) e, se o token é válido, põe `active`. A venda passa a valer
 * por polling + botão "Já paguei" (o webhook passa a ser só um extra).
 */
export const activateMercadoPagoPixConfig = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => parseOrFriendlyError(targetSchema, data))
  .handler(async ({ data, context }) => {
    const scope = await resolveScope(context.userId, data);
    assertCanSavePixConfig(scope);
    requireBranchId(scope);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;

    const existing = await findPixConfig(admin, scope);
    if (!existing) {
      throw new Error("Não há Recebimento Pix configurado para esta filial.");
    }
    if (existing.psp_provider !== "mercadopago") {
      throw new Error("A ativação manual só vale para o Mercado Pago.");
    }
    if (existing.status === "active") {
      return { success: true, config: toPublicConfig(existing), alreadyActive: true };
    }
    if (!existing.access_token_encrypted) {
      throw new Error("Informe o token de acesso do Mercado Pago antes de ativar.");
    }
    let accessToken: string | null;
    try {
      accessToken = decryptSecret(existing.access_token_encrypted) as string | null;
    } catch {
      throw new Error("Não foi possível ler o token salvo. Informe o token atual novamente.");
    }
    if (!accessToken) {
      throw new Error("Informe o token de acesso do Mercado Pago antes de ativar.");
    }

    // Token de testes não vende — a ativação não pode reativar uma
    // config que nunca receberia PIX de verdade.
    assertMercadoPagoProductionMode("mercadopago", accessToken);

    const adapter = getPixPspAdapter("mercadopago");
    let validation: { ok: true; mode?: "test" | "live" } | { ok: false; error: string };
    try {
      validation = await withTimeout(
        adapter.validateCredentials({ accessToken, pixKey: existing.pix_key }),
        15_000,
        "Não consegui validar agora — tente de novo em instantes.",
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Não consegui validar agora — tente de novo em instantes.";
      await markPixConfigError(admin, existing, message).catch(() => undefined);
      throw new Error(message);
    }
    if (!validation || validation.ok === false) {
      const message =
        (validation as { error?: string } | null)?.error?.trim() ||
        "Não consegui validar as credenciais do Mercado Pago. Confira o token.";
      await markPixConfigError(admin, existing, message).catch(() => undefined);
      throw new Error(message);
    }

    const now = new Date().toISOString();
    const { data: updated, error } = await admin
      .from("branch_pix_configs")
      .update({ status: "active", last_validated_at: now, last_error: null, updated_at: now })
      .eq("id", existing.id)
      .select(PIX_CONFIG_COLUMNS)
      .single();
    if (error || !updated) {
      throw new Error("Não foi possível ativar as vendas. Tente de novo.");
    }
    return { success: true, config: toPublicConfig(updated as BranchPixConfigRow) };
  });

// ---------------------------------------------------------------------------
// Planos pagos
// ---------------------------------------------------------------------------

/**
 * Insere um plano pago. NÃO consulta `branch_pix_configs`: a oferta (plano)
 * não depende do Recebimento Pix — o plano só passa a vender quando o PSP
 * estiver configurado e ativo. Devolve a linha crua (mesmo motivo do
 * `upsertPixConfigMode`: a conversão pública fica no handler).
 */
export async function insertPaidPlan(
  admin: any,
  scope: Scope,
  data: {
    name: string;
    durationMinutes: number;
    amountCents: number;
    downloadKbps: number | null;
    uploadKbps: number | null;
  },
): Promise<PaidPlanRow> {
  assertNoActivePlanWithName(await findActivePlanByName(admin, scope, data.name, null));

  const now = new Date().toISOString();
  const { data: plan, error } = await admin
    .from("wifi_paid_plans")
    .insert({
      company_id: scope.companyId,
      branch_id: scope.branchId,
      name: data.name,
      duration_minutes: data.durationMinutes,
      amount_cents: data.amountCents,
      download_kbps: data.downloadKbps,
      upload_kbps: data.uploadKbps,
      is_active: true,
      created_at: now,
      updated_at: now,
    })
    .select(PLAN_COLUMNS)
    .single();
  if (error || !plan) {
    if (isMissingCaixaExtraTable(error)) throw missingTableError();
    if (isUniqueViolation(error)) {
      throw new Error("Já existe um plano ativo com esse nome.");
    }
    throw new Error("Não foi possível criar o plano.");
  }
  return plan as PaidPlanRow;
}

/**
 * Semeia os planos padrão do Caixa Extra (`DEFAULT_PAID_PLANS`) na filial.
 *
 * Regra (ordem do Gabriel, 05/12): toda filial que ativa/configura o Pix
 * pela primeira vez já nasce com os 3 planos, sem cadastrar na mão.
 * - Só semeia quando a filial ainda não tem NENHUM plano (nem ativo nem
 *   inativo): filial com planos personalizados nunca é alterada.
 * - Idempotente: rodar 2x não duplica — a 2ª vez vê os planos e não cria
 *   nada; e uma semeadura concorrente (mesmo nome) é engolida pela
 *   unicidade (company_id, branch_id, name) da tabela.
 *
 * Devolve quantos planos foram criados. Erro inesperado (ex.: tabela
 * ausente) propaga — quem chama decide (os salvamentos de config/modo
 * chamam via `seedDefaultPaidPlansBestEffort` e nunca falham por isso).
 */
export async function seedDefaultPaidPlans(admin: any, scope: Scope): Promise<number> {
  if (!scope.branchId) return 0;

  const { data: existingPlans, error: countError } = await admin
    .from("wifi_paid_plans")
    .select("id")
    .eq("company_id", scope.companyId)
    .eq("branch_id", scope.branchId);
  if (countError) {
    if (isMissingCaixaExtraTable(countError)) throw missingTableError();
    throw new Error("Não foi possível verificar os planos existentes.");
  }
  if (Array.isArray(existingPlans) && existingPlans.length > 0) return 0;

  let created = 0;
  for (const plan of DEFAULT_PAID_PLANS) {
    try {
      await insertPaidPlan(admin, scope, plan);
      created += 1;
    } catch (error) {
      // Nome já existe (semeadura concorrente ganhou a corrida, ou a
      // filial já tinha um plano com o mesmo nome): pula sem duplicar.
      if (error instanceof Error && error.message.includes("Já existe um plano ativo")) {
        continue;
      }
      throw error;
    }
  }
  return created;
}

/** Semeadura best-effort nos salvamentos: nunca derruba o salvamento. */
async function seedDefaultPaidPlansBestEffort(admin: any, scope: Scope): Promise<void> {
  try {
    await seedDefaultPaidPlans(admin, scope);
  } catch (error) {
    console.error("[caixa-extra] seedDefaultPaidPlans falhou:", error);
  }
}

export const createPaidPlan = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => parseOrFriendlyError(createPlanSchema, data))
  .handler(async ({ data, context }) => {
    const scope = await resolveScope(context.userId, data);
    assertCanManagePlans(scope);
    requireBranchId(scope);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;

    // Mínimo do PSP ativo (Fase 3, item 19 — M11): dentro do handler
    // (server-only), não no insertPaidPlan — função comum do
    // .functions.ts não pode usar import .server (quebra o build).
    await assertPlanAmountForBranch(admin, scope.branchId, data.amountCents);

    const row = await insertPaidPlan(admin, scope, data);
    return { success: true, plan: toPublicPlan(row) };
  });

export const updatePaidPlan = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => parseOrFriendlyError(updatePlanSchema, data))
  .handler(async ({ data, context }) => {
    const scope = await resolveScope(context.userId, data);
    assertCanManagePlans(scope);
    requireBranchId(scope);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;

    const plan = await findPlanInScope(admin, scope, data.planId);
    if (!plan) throw new Error("Plano não encontrado.");

    assertNoActivePlanWithName(await findActivePlanByName(admin, scope, data.name, data.planId));
    await assertPlanAmountForBranch(admin, scope.branchId, data.amountCents);

    const { data: updated, error } = await admin
      .from("wifi_paid_plans")
      .update({
        name: data.name,
        duration_minutes: data.durationMinutes,
        amount_cents: data.amountCents,
        download_kbps: data.downloadKbps,
        upload_kbps: data.uploadKbps,
        updated_at: new Date().toISOString(),
      })
      .eq("id", data.planId)
      .select(PLAN_COLUMNS)
      .single();
    if (error || !updated) {
      if (isMissingCaixaExtraTable(error)) throw missingTableError();
      if (isUniqueViolation(error)) {
        throw new Error("Já existe um plano ativo com esse nome.");
      }
      throw new Error("Não foi possível atualizar o plano.");
    }
    // Editar um plano nunca altera passes já vendidos (snapshot no passe).
    return { success: true, plan: toPublicPlan(updated as PaidPlanRow) };
  });

export const setPaidPlanActive = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => parseOrFriendlyError(setPlanActiveSchema, data))
  .handler(async ({ data, context }) => {
    const scope = await resolveScope(context.userId, data);
    assertCanManagePlans(scope);
    requireBranchId(scope);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;

    const plan = await findPlanInScope(admin, scope, data.planId);
    if (!plan) throw new Error("Plano não encontrado.");

    if (data.isActive) {
      assertNoActivePlanWithName(await findActivePlanByName(admin, scope, plan.name, data.planId));
    }

    const { data: updated, error } = await admin
      .from("wifi_paid_plans")
      .update({ is_active: data.isActive, updated_at: new Date().toISOString() })
      .eq("id", data.planId)
      .select(PLAN_COLUMNS)
      .single();
    if (error || !updated) {
      if (isMissingCaixaExtraTable(error)) throw missingTableError();
      if (isUniqueViolation(error)) {
        throw new Error("Já existe um plano ativo com esse nome.");
      }
      throw new Error("Não foi possível atualizar o plano.");
    }
    return { success: true, plan: toPublicPlan(updated as PaidPlanRow) };
  });

// ---------------------------------------------------------------------------
// Modo pago (manual / automático)
// ---------------------------------------------------------------------------

/**
 * Grava o modo de cobrança (manual / horário) da filial. Quando ainda não
 * existe linha em `branch_pix_configs`, CRIA a linha em `pending`, sem PSP
 * (`psp_provider` NULL — migration 20261205130000 deixa a coluna anulável).
 * É isso que desacopla a montagem da oferta do Recebimento Pix: o dono
 * monta horário e planos antes de configurar o PSP, e a cobrança só libera
 * quando o PSP estiver validado e ativo (fail-open no portal pago).
 * Só manual_override / auto_schedule / timezone. Nada em hotspot_configs.
 *
 * Devolve a linha crua do banco (sem passar por `toPublicConfig`): a
 * conversão para o tipo público usa `maskStoredSecret` (`crypto.server`) e
 * este helper é exportado do módulo de server functions — o build do
 * cliente barra qualquer código fora de handlers que alcance um
 * `*.server.*`. A conversão acontece no handler.
 */
export async function upsertPixConfigMode(
  admin: any,
  scope: Scope,
  input: {
    manualOverride: boolean;
    autoSchedule?: Record<string, { open: string; close: string } | undefined> | null | undefined;
    timezone?: string | undefined;
  },
): Promise<BranchPixConfigRow> {
  const existing = await findPixConfig(admin, scope);
  const now = new Date().toISOString();

  if (existing) {
    const patch: Record<string, unknown> = {
      manual_override: input.manualOverride,
      updated_at: now,
    };
    if (input.autoSchedule !== undefined) patch["auto_schedule"] = input.autoSchedule;
    if (input.timezone !== undefined) patch["timezone"] = input.timezone;

    const { data: updated, error } = await admin
      .from("branch_pix_configs")
      .update(patch)
      .eq("id", existing.id)
      .select(PIX_CONFIG_COLUMNS)
      .single();
    if (error || !updated) {
      if (isMissingCaixaExtraTable(error)) throw missingTableError();
      throw new Error("Não foi possível atualizar o modo de cobrança.");
    }
    return updated as BranchPixConfigRow;
  }

  const { data: inserted, error } = await admin
    .from("branch_pix_configs")
    .insert({
      company_id: scope.companyId,
      branch_id: scope.branchId,
      psp_provider: null,
      status: "pending",
      manual_override: input.manualOverride,
      auto_schedule: input.autoSchedule ?? null,
      timezone: input.timezone ?? "America/Sao_Paulo",
      created_at: now,
      updated_at: now,
    })
    .select(PIX_CONFIG_COLUMNS)
    .single();
  if (error || !inserted) {
    if (isMissingCaixaExtraTable(error)) throw missingTableError();
    throw new Error("Não foi possível atualizar o modo de cobrança.");
  }
  return inserted as BranchPixConfigRow;
}

export const setPaidMode = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => parseOrFriendlyError(setPaidModeSchema, data))
  .handler(async ({ data, context }) => {
    const scope = await resolveScope(context.userId, data);
    assertCanSavePixConfig(scope);
    requireBranchId(scope);
    if (data.timezone) assertValidTimezone(data.timezone);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;

    const row = await upsertPixConfigMode(admin, scope, {
      manualOverride: data.manualOverride,
      autoSchedule: data.autoSchedule,
      timezone: data.timezone,
    });
    // Primeira ativação do modo na filial: nasce com os planos padrão
    // (só quando ainda não há nenhum plano; best-effort).
    await seedDefaultPaidPlansBestEffort(admin, scope);
    const config = toPublicConfig(row);
    if (!config) {
      throw new Error("Não foi possível atualizar o modo de cobrança.");
    }
    return { success: true, config };
  });

// ---------------------------------------------------------------------------
// Visão geral (rota /caixa-extra)
// ---------------------------------------------------------------------------

export type CaixaExtraOverviewResponse = {
  role: Scope["role"];
  rows: CaixaExtraOverviewRow[];
  totals: CaixaExtraOverviewTotals;
  migrationRequired: boolean;
};

type OverviewCompanyRow = {
  id: string;
  name: string;
  trade_name: string | null;
  legal_name: string | null;
  reseller_id: string | null;
};

type OverviewBranchRow = {
  id: string;
  company_id: string;
  name: string;
  trade_name: string | null;
  legal_name: string | null;
  reseller_id: string | null;
  is_headquarters: boolean | null;
};

const ZERO_TOTALS: CaixaExtraOverviewTotals = {
  activePlans: 0,
  paidPasses: 0,
  revenueTodayCents: 0,
  revenue7dCents: 0,
  revenue30dCents: 0,
};

/**
 * Unidades no escopo do usuário + agregados por filial (PSP, planos
 * ativos, passes pagos, receita hoje/7d/30d).
 *
 * Escopo (mesmo padrão de `resolveScope`): adm vê todas as unidades;
 * matriz só as da própria empresa; filial só a dela; revenda só as
 * empresas/filiais do próprio reseller_id (reseller da filial, ou da
 * empresa quando a filial não tem um próprio).
 *
 * A unidade é a BRANCH (filial ou sede): a empresa de uma só unidade
 * opera o hotspot na sede, e é nela que o dono configura o Recebimento
 * Pix. `getPortals` não serve aqui: ele devolve itens de portal (sedes +
 * filiais + eventos) pelo client com RLS, sem os agregados e sem
 * distinguir a unidade de cobrança.
 */
export const listCaixaExtraOverview = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<CaixaExtraOverviewResponse> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;

    const { data: roles, error: rolesError } = await admin
      .from("user_roles")
      .select("role, company_id, branch_id, reseller_id")
      .eq("user_id", context.userId);
    if (rolesError) throw new Error("Não foi possível validar as permissões.");

    const primaryRole = ([...(roles ?? [])] as UserRoleRow[]).sort(
      (a, b) => ROLE_PRIORITY.indexOf(a.role) - ROLE_PRIORITY.indexOf(b.role),
    )[0];
    if (!primaryRole) throw new Error("Usuário sem perfil de acesso configurado.");
    const role = primaryRole.role;

    const [{ data: companies, error: companiesError }, { data: branches, error: branchesError }] =
      await Promise.all([
        admin.from("companies").select("id, name, trade_name, legal_name, reseller_id"),
        admin
          .from("branches")
          .select("id, company_id, name, trade_name, legal_name, reseller_id, is_headquarters"),
      ]);
    if (companiesError || branchesError) {
      throw new Error("Não foi possível listar as unidades do Caixa Extra.");
    }

    const companyById = new Map<string, OverviewCompanyRow>(
      ((companies as OverviewCompanyRow[] | null) ?? []).map((company) => [company.id, company]),
    );
    const allBranches = (branches as OverviewBranchRow[] | null) ?? [];

    const inScope = (branch: OverviewBranchRow): boolean => {
      // A sede também é unidade de Caixa Extra: a empresa de uma só
      // unidade opera o hotspot na sede.
      if (role === "adm") return true;
      if (role === "matriz") return branch.company_id === primaryRole.company_id;
      if (role === "filial") return branch.id === primaryRole.branch_id;
      if (role === "revenda") {
        if (!primaryRole.reseller_id) return false;
        const companyResellerId = companyById.get(branch.company_id)?.reseller_id ?? null;
        return (
          branch.reseller_id === primaryRole.reseller_id ||
          companyResellerId === primaryRole.reseller_id
        );
      }
      return false;
    };

    const units = allBranches.filter(inScope).map((branch) => {
      const company = companyById.get(branch.company_id);
      return {
        branchId: branch.id,
        companyId: branch.company_id,
        companyName: getCompanyDisplayName(company ?? null),
        branchName: getBranchDisplayName(branch),
        isHeadquarters: branch.is_headquarters === true,
      };
    });

    if (units.length === 0) {
      return { role, rows: [], totals: ZERO_TOTALS, migrationRequired: false };
    }

    const branchIds = units.map((unit) => unit.branchId);
    try {
      const [
        { data: configs, error: configsError },
        { data: plans, error: plansError },
        { data: passes, error: passesError },
      ] = await Promise.all([
        admin
          .from("branch_pix_configs")
          .select("branch_id, psp_provider, status")
          .in("branch_id", branchIds),
        admin.from("wifi_paid_plans").select("branch_id, is_active").in("branch_id", branchIds),
        admin
          .from("wifi_paid_passes")
          .select("id, branch_id, paid_at")
          .in("branch_id", branchIds)
          .eq("status", "paid"),
      ]);
      const firstError = configsError ?? plansError ?? passesError;
      if (firstError) {
        if (isMissingCaixaExtraTable(firstError)) {
          return { role, rows: [], totals: ZERO_TOTALS, migrationRequired: true };
        }
        throw new Error("Não foi possível carregar a visão geral do Caixa Extra.");
      }

      const paidPassIds = ((passes as { id: string }[] | null) ?? []).map((pass) => pass.id);
      let charges: { pass_id: string; amount_cents: number; paid_at: string | null }[] | null = [];
      if (paidPassIds.length > 0) {
        const { data: chargesData, error: chargesError } = await admin
          .from("wifi_paid_charges")
          .select("pass_id, amount_cents, paid_at")
          .in("pass_id", paidPassIds);
        if (chargesError) {
          if (isMissingCaixaExtraTable(chargesError)) {
            return { role, rows: [], totals: ZERO_TOTALS, migrationRequired: true };
          }
          throw new Error("Não foi possível carregar a visão geral do Caixa Extra.");
        }
        charges = chargesData as typeof charges;
      }

      const { rows, totals } = summarizeCaixaExtraOverview({
        units,
        configs: (
          (configs as { branch_id: string; psp_provider: string | null; status: string }[] | null) ??
          []
        ).map((config) => ({
          branchId: config.branch_id,
          pspProvider: config.psp_provider,
          status: config.status,
        })),
        plans: ((plans as { branch_id: string; is_active: boolean }[] | null) ?? []).map(
          (plan) => ({ branchId: plan.branch_id, isActive: plan.is_active }),
        ),
        paidPasses: (
          (passes as { id: string; branch_id: string; paid_at: string | null }[] | null) ?? []
        ).map((pass) => ({ id: pass.id, branchId: pass.branch_id, paidAt: pass.paid_at })),
        charges: (
          (charges as { pass_id: string; amount_cents: number; paid_at: string | null }[] | null) ??
          []
        ).map((charge) => ({
          passId: charge.pass_id,
          amountCents: charge.amount_cents,
          paidAt: charge.paid_at,
        })),
      });
      return { role, rows, totals, migrationRequired: false };
    } catch (error) {
      if (isMissingCaixaExtraTable(error)) {
        return { role, rows: [], totals: ZERO_TOTALS, migrationRequired: true };
      }
      throw error;
    }
  });

// ---------------------------------------------------------------------------
// Relatório de vendas (rota /caixa-extra, por filial)
// ---------------------------------------------------------------------------

export type CaixaExtraSalesReportResponse = {
  report: CaixaExtraReport;
  timezone: string;
  /** Vendas presas em `config_unavailable`: a baixa automática nunca vai
   * confirmá-las com a config atual (PSP trocado, config inativa ou sem
   * token). O relatório mostra o alerta com o dado que já existe. */
  stuckPendingPasses: StuckPendingPixPass[];
};

/**
 * Vendas de UMA filial: KPIs (hoje/7d/30d, ticket médio, horário de pico),
 * série diária (7 dias), série por hora (24h) e últimas vendas.
 *
 * Escopo igual ao da visão geral: adm vê qualquer filial; matriz só as da
 * própria empresa; filial só a dela; revenda só as do próprio reseller_id.
 * Fora do escopo, erro genérico (sem revelar se a filial existe).
 *
 * Sem migration ainda: devolve o relatório zerado com
 * `migrationRequired` embutido no erro? Não — sem as tabelas o relatório
 * não existe; nesse caso retorna zeros (a rota já mostra o aviso de
 * migration da visão geral). A consulta de passes usa `paid_at` para
 * filtrar os últimos 30 dias no banco e limitar o volume.
 */
export const listCaixaExtraSalesReport = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    parseOrFriendlyError(z.object({ branchId: z.string().uuid() }), data),
  )
  .handler(async ({ context, data }): Promise<CaixaExtraSalesReportResponse> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;

    const { data: roles, error: rolesError } = await admin
      .from("user_roles")
      .select("role, company_id, branch_id, reseller_id")
      .eq("user_id", context.userId);
    if (rolesError) throw new Error("Não foi possível validar as permissões.");

    const primaryRole = ([...(roles ?? [])] as UserRoleRow[]).sort(
      (a, b) => ROLE_PRIORITY.indexOf(a.role) - ROLE_PRIORITY.indexOf(b.role),
    )[0];
    if (!primaryRole) throw new Error("Usuário sem perfil de acesso configurado.");
    const role = primaryRole.role;

    const [{ data: branch, error: branchError }, { data: config }] = await Promise.all([
      admin
        .from("branches")
        .select("id, company_id, reseller_id")
        .eq("id", data.branchId)
        .maybeSingle(),
      admin
        .from("branch_pix_configs")
        .select("timezone, psp_provider, status, access_token_encrypted")
        .eq("branch_id", data.branchId)
        .maybeSingle(),
    ]);
    if (branchError) throw new Error("Não foi possível carregar o relatório de vendas.");
    if (!branch) throw new Error("Filial fora do seu acesso.");

    const inScope =
      role === "adm" ||
      (role === "matriz" && branch.company_id === primaryRole.company_id) ||
      (role === "filial" && branch.id === primaryRole.branch_id) ||
      (role === "revenda" &&
        Boolean(primaryRole.reseller_id) &&
        branch.reseller_id === primaryRole.reseller_id);
    if (!inScope) throw new Error("Filial fora do seu acesso.");

    const timezone =
      typeof config?.timezone === "string" && config.timezone.trim() !== ""
        ? config.timezone
        : "America/Sao_Paulo";

    const { data: passes, error: passesError } = await admin
      .from("wifi_paid_passes")
      .select("id, plan_id, paid_at, rescue_code")
      .eq("branch_id", data.branchId)
      .eq("status", "paid")
      .gte("paid_at", new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString())
      .order("paid_at", { ascending: false })
      .limit(500);
    if (passesError) {
      if (isMissingCaixaExtraTable(passesError)) {
        return {
          report: summarizeCaixaExtraSalesReport({ charges: [], passes: [], timezone }),
          timezone,
          stuckPendingPasses: [],
        };
      }
      throw new Error("Não foi possível carregar o relatório de vendas.");
    }

    const paidPasses = (
      passes as { id: string; plan_id: string | null; paid_at: string | null; rescue_code: string | null }[] | null
    ) ?? [];
    const planIds = [...new Set(paidPasses.map((pass) => pass.plan_id).filter(Boolean))] as string[];
    const passIds = paidPasses.map((pass) => pass.id);

    const [plansResult, chargesResult] = await Promise.all([
      planIds.length > 0
        ? admin.from("wifi_paid_plans").select("id, name").in("id", planIds)
        : Promise.resolve({ data: [], error: null }),
      passIds.length > 0
        ? admin
            .from("wifi_paid_charges")
            .select("pass_id, amount_cents, paid_at")
            .in("pass_id", passIds)
        : Promise.resolve({ data: [], error: null }),
    ]);

    // Estornos (Fase 3, item 16 — B11): linha própria no relatório — o
    // passe estornado some da receita, mas o rastro fica visível.
    const { data: refundedPasses } = await admin
      .from("wifi_paid_passes")
      .select("id, plan_id, amount_cents, refunded_at")
      .eq("branch_id", data.branchId)
      .eq("status", "refunded")
      .gte("refunded_at", new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString())
      .order("refunded_at", { ascending: false })
      .limit(100);
    const refundPlanIds = [
      ...new Set(
        (((refundedPasses as { plan_id: string | null }[] | null) ?? []).map((pass) => pass.plan_id).filter(Boolean) as string[]),
      ),
    ].filter((planId) => !planIds.includes(planId));
    const refundPlansResult =
      refundPlanIds.length > 0
        ? await admin.from("wifi_paid_plans").select("id, name").in("id", refundPlanIds)
        : { data: [], error: null };
    // Sem a tabela de planos, a venda aparece sem nome — o relatório segue.
    // Sem a tabela de cobranças, não há o que somar: relatório zerado.
    if (chargesResult.error) {
      if (isMissingCaixaExtraTable(chargesResult.error)) {
        return {
          report: summarizeCaixaExtraSalesReport({ charges: [], passes: [], timezone }),
          timezone,
          stuckPendingPasses: [],
        };
      }
      throw new Error("Não foi possível carregar o relatório de vendas.");
    }

    const planNameById = new Map<string, string>(
      (((plansResult.data as { id: string; name: string }[] | null) ?? []).map((plan) => [
        plan.id,
        plan.name,
      ]) as [string, string][]),
    );
    for (const plan of ((refundPlansResult.data as { id: string; name: string }[] | null) ?? [])) {
      planNameById.set(plan.id, plan.name);
    }

    const report = summarizeCaixaExtraSalesReport({
      charges: (
        (chargesResult.data as { pass_id: string; amount_cents: number; paid_at: string | null }[] | null) ?? []
      ).map((charge) => ({
        passId: charge.pass_id,
        amountCents: charge.amount_cents,
        paidAt: charge.paid_at,
      })),
      passes: paidPasses.map((pass) => ({
        id: pass.id,
        planName: pass.plan_id ? (planNameById.get(pass.plan_id) ?? null) : null,
        paidAt: pass.paid_at,
        rescueCode: pass.rescue_code ?? null,
      })),
      refunds: (((refundedPasses as { id: string; plan_id: string | null; amount_cents: number | null; refunded_at: string | null }[] | null) ?? []).map((pass) => ({
        refundedAt: pass.refunded_at ?? new Date().toISOString(),
        planName: pass.plan_id ? (planNameById.get(pass.plan_id) ?? null) : null,
        amountCents: pass.amount_cents ?? 0,
        passId: pass.id,
      }))),
      timezone,
    });
    // Vendas presas em `config_unavailable`: a baixa automática nunca vai
    // confirmá-las com a config atual. Nunca quebra o relatório — sem
    // dado, o alerta some.
    const stuckPendingPasses = await findStuckPendingPixPasses(
      admin,
      data.branchId,
      config ?? null,
    );
    return { report, timezone, stuckPendingPasses };
  });

// ---------------------------------------------------------------------------
// Conferir pagamento por txid, regenerar código de resgate e saúde da
// confirmação automática (Fase 1 da auditoria do Caixa Extra)
// ---------------------------------------------------------------------------

/**
 * Mesmo escopo do relatório de vendas: adm vê qualquer filial; matriz só
 * as da própria empresa; filial só a dela; revenda só as do próprio
 * reseller_id. Fora do escopo, erro genérico (sem revelar se a filial
 * existe).
 */
async function assertBranchReportScope(
  admin: any,
  userId: string,
  branchId: string,
): Promise<void> {
  const { data: roles, error: rolesError } = await admin
    .from("user_roles")
    .select("role, company_id, branch_id, reseller_id")
    .eq("user_id", userId);
  if (rolesError) throw new Error("Não foi possível validar as permissões.");
  const primaryRole = ([...(roles ?? [])] as UserRoleRow[]).sort(
    (a, b) => ROLE_PRIORITY.indexOf(a.role) - ROLE_PRIORITY.indexOf(b.role),
  )[0];
  if (!primaryRole) throw new Error("Usuário sem perfil de acesso configurado.");
  const role = primaryRole.role;
  const { data: branch, error: branchError } = await admin
    .from("branches")
    .select("id, company_id, reseller_id")
    .eq("id", branchId)
    .maybeSingle();
  if (branchError) throw new Error("Não foi possível validar as permissões.");
  if (!branch) throw new Error("Filial fora do seu acesso.");
  const inScope =
    role === "adm" ||
    (role === "matriz" && branch.company_id === primaryRole.company_id) ||
    (role === "filial" && branch.id === primaryRole.branch_id) ||
    (role === "revenda" &&
      Boolean(primaryRole.reseller_id) &&
      branch.reseller_id === primaryRole.reseller_id);
  if (!inScope) throw new Error("Filial fora do seu acesso.");
}

export type CheckPixPassPaymentResult = {
  status: "paid" | "pending" | "expired" | "refunded" | "not_found";
  message: string;
  planName: string | null;
  amountCents: number | null;
  expiresAt: string | null;
};

/**
 * Conferir pagamento por txid (Fase 1, A5): o botão do painel para o
 * dono quando o cliente diz que pagou e nada liberou. Verifica na API do
 * PSP com o claim de 8 s (a mesma baixa do cron) — nunca a partir do
 * que o cliente afirma. O passe tem que ser da filial do dono.
 */
export const checkPixPassPayment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    parseOrFriendlyError(
      z.object({ branchId: z.string().uuid(), txid: z.string().trim().min(1).max(64) }),
      data,
    ),
  )
  .handler(async ({ context, data }): Promise<CheckPixPassPaymentResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;
    await assertBranchReportScope(admin, context.userId, data.branchId);

    const notFound: CheckPixPassPaymentResult = {
      status: "not_found",
      message: "Não encontrei um pagamento com esse código nesta filial. Confira o código e tente de novo.",
      planName: null,
      amountCents: null,
      expiresAt: null,
    };
    if (!isValidPixTxid(data.txid)) return notFound;

    let pass = await findPixPassByTxid(admin, data.txid);
    if (!pass || pass.branch_id !== data.branchId) return notFound;

    const formatUntil = (expiresAt: string | null): string => {
      if (!expiresAt) return "";
      const ms = Date.parse(expiresAt);
      if (!Number.isFinite(ms)) return "";
      try {
        return new Intl.DateTimeFormat("pt-BR", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "America/Sao_Paulo",
        }).format(new Date(ms));
      } catch {
        return "";
      }
    };

    if (pass.status === "paid") {
      const until = formatUntil(pass.expires_at);
      return {
        status: "paid",
        message: `Pagamento confirmado — ${pass.plan_name ?? "plano"} liberado${until ? ` até ${until}` : ""}.`,
        planName: pass.plan_name,
        amountCents: pass.amount_cents,
        expiresAt: pass.expires_at,
      };
    }
    if (pass.status === "refunded") {
      return {
        status: "refunded",
        message: "Esse pagamento foi estornado no banco — o acesso já foi revogado.",
        planName: pass.plan_name,
        amountCents: pass.amount_cents,
        expiresAt: pass.expires_at,
      };
    }
    if (pass.status === "expired") {
      return {
        status: "expired",
        message: "Esse código expirou sem pagamento. O cliente precisa gerar um novo código.",
        planName: pass.plan_name,
        amountCents: pass.amount_cents,
        expiresAt: pass.expires_at,
      };
    }
    if (pass.status !== "pending") return notFound;

    const outcome = await verifyAndSettlePixPass(admin, pass, { source: "manual" });
    if (outcome.outcome === "applied" || outcome.outcome === "duplicate") {
      const fresh = await findPixPassByTxid(admin, data.txid);
      if (fresh) pass = fresh;
      const until = formatUntil(pass.expires_at);
      return {
        status: "paid",
        message: `Pagamento confirmado agora — ${pass.plan_name ?? "plano"} liberado${until ? ` até ${until}` : ""}.`,
        planName: pass.plan_name,
        amountCents: pass.amount_cents,
        expiresAt: pass.expires_at,
      };
    }
    if (outcome.outcome === "refunded") {
      return {
        status: "refunded",
        message: "Esse pagamento foi estornado no banco — o acesso já foi revogado.",
        planName: pass.plan_name,
        amountCents: pass.amount_cents,
        expiresAt: pass.expires_at,
      };
    }
    return {
      status: "pending",
      message:
        "Ainda não consta pagamento para esse código. Se o cliente já pagou, aguarde alguns segundos e toque de novo.",
      planName: pass.plan_name,
      amountCents: pass.amount_cents,
      expiresAt: pass.expires_at,
    };
  });

/**
 * Gerar um novo código de resgate (Fase 1, A2): o código é de uso único,
 * então quem trocou de aparelho de novo precisa de um novo — o dono gera
 * aqui e passa ao cliente. O código antigo morre na hora e o uso anterior
 * é zerado. Só para venda ativa (paga e dentro do prazo).
 */
export const regeneratePixRescueCode = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    parseOrFriendlyError(
      z.object({ branchId: z.string().uuid(), passId: z.string().uuid() }),
      data,
    ),
  )
  .handler(async ({ context, data }): Promise<{ rescueCode: string }> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;
    await assertBranchReportScope(admin, context.userId, data.branchId);

    const { data: pass, error } = await admin
      .from("wifi_paid_passes")
      .select("id, branch_id, status, expires_at")
      .eq("id", data.passId)
      .eq("branch_id", data.branchId)
      .maybeSingle();
    if (error || !pass) throw new Error("Não encontrei essa venda nesta filial.");
    if (
      pass.status !== "paid" ||
      !pass.expires_at ||
      Date.parse(pass.expires_at) <= Date.now()
    ) {
      throw new Error("Só dá para gerar um novo código para uma venda ativa.");
    }

    const { data: code, error: codeError } = await admin.rpc("generate_pix_rescue_code");
    if (codeError || typeof code !== "string" || !code) {
      throw new Error("Não consegui gerar um novo código. Tente de novo.");
    }
    const { error: updateError } = await admin
      .from("wifi_paid_passes")
      .update({
        rescue_code: code,
        rescue_code_used_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", pass.id);
    if (updateError) throw new Error("Não consegui gerar um novo código. Tente de novo.");
    return { rescueCode: code };
  });

/**
 * Saúde da confirmação automática (Fase 1, A10): lê a RPC
 * `pix_settle_health()` (migration da Fase 1) e interpreta em linguagem
 * leiga. Sem a migration aplicada, a RPC não existe e o cartão mostra
 * "indisponível" — nunca quebra o relatório.
 */
export const getPixSettleHealth = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    parseOrFriendlyError(z.object({ branchId: z.string().uuid() }), data),
  )
  .handler(async ({ context, data }): Promise<PixSettleHealth> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as any;
    await assertBranchReportScope(admin, context.userId, data.branchId);
    const { data: raw, error } = await admin.rpc("pix_settle_health");
    if (error || !raw) {
      return interpretPixSettleHealth(null);
    }
    return interpretPixSettleHealth(raw as PixSettleHealthRaw);
  });
