/**
 * Caixa Extra — P1 (PR 0): unidade de cobrança única.
 *
 * O problema: "matriz sem filial" tinha DUAS representações no código, e
 * cada ponto resolvia o caso à sua maneira — ou não resolvia:
 *
 * - Tabelas de cobrança (`branch_pix_configs`, `wifi_paid_plans`,
 *   `wifi_paid_passes`): `branch_id NOT NULL` — a Sede é a linha da
 *   filial sede em `branches` (`is_headquarters = true`). Nunca NULL.
 * - Tabelas do hotspot (`hotspot_configs`, `hotspot_devices`):
 *   `branch_id` anulável — a Sede é `branch_id NULL`.
 *
 * Antes desta PR, o painel resolvia o alvo "empresa" como `branchId: null`
 * e as consultas de cobrança faziam `branch_id IS NULL` — que não casa
 * com NADA nas tabelas NOT NULL (a tela de Recebimento Pix da Sede
 * voltava vazia mesmo com config salva), ou `.eq("branch_id", null)` —
 * que também não casa com NULL no PostgREST (o plano da Sede nunca era
 * achado por nome/id). E o authorize tinha três reescritas ad-hoc de
 * "RB sem filial → sede" espalhadas em `hotspot-access.server.ts`.
 *
 * Este módulo é o único lugar que sabe resolver a unidade:
 * - `resolveBillingUnit(admin, { companyId, branchId? })`: branch dada →
 *   valida que pertence à empresa; sem branch → a filial sede. `null`
 *   quando não há sede (empresa sem linha de sede em `branches` — o
 *   caso que o médio prazo resolve criando a linha; aqui é fail-open).
 * - `applyBillingUnitFilter`: o filtro canônico das tabelas de cobrança
 *   — SEMPRE com escopo de `company_id` + `branch_id` real. O ternário
 *   `branchId ? eq : is(null)` não existe mais nos chamadores.
 * - `applyHotspotUnitFilter`: o filtro canônico das tabelas do hotspot —
 *   a Sede continua `branch_id NULL` nelas. O ternário vive só aqui.
 * - `resolveBillingScope`: o contrato único do painel (alvo empresa ou
 *   filial + checagem de papel), substituindo as duas cópias de
 *   `resolveScope` de `caixa-extra.functions.ts` e
 *   `hotspot-config.functions.ts`. Devolve o alvo do painel (`branchId`
 *   pode ser null = empresa) E a unidade de cobrança resolvida.
 *
 * Regra de ouro: nada fora daqui decide o que é "a Sede". Quem precisa
 * da unidade de cobrança usa `billingUnit`; quem precisa do alvo do
 * painel/hotspot usa `branchId`.
 *
 * O arquivo é `billing-unit.ts` — NÃO `billing-unit.server.ts` — de
 * propósito: os `.functions.ts` (Caixa Extra, hotspot, portal) importam
 * estes helpers e são importados por componentes do cliente; o plugin
 * de import-protection do TanStack Start nega import estático de
 * `*.server.*` a partir deles e o build quebra. O módulo não tem nenhum
 * import estático server-only (o admin do Supabase entra por
 * `await import()` dentro das funções) — a lógica aqui é server-only
 * por uso (só handlers/rotas `.server` a chamam), não por sufixo. Não
 * renomear para `.server.ts`.
 */

export type BillingUnitRef = {
  companyId: string;
  /** Id real da filial em `branches` — nunca null nas tabelas de cobrança. */
  branchId: string;
};

export type BillingUnit = BillingUnitRef & {
  /** true quando a unidade é a sede da empresa (`is_headquarters`). */
  isHeadquarters: boolean;
};

export type BillingUnitInput = {
  companyId: string;
  /** Id da filial, ou null/ausente quando o alvo é a empresa (Sede). */
  branchId?: string | null;
};

export type BillingRole = "adm" | "matriz" | "filial" | "revenda";

export type PanelTarget = {
  kind: "company" | "branch";
  targetId: string;
};

export type BillingScope = {
  companyId: string;
  /** Alvo do painel — null quando o alvo é a empresa (Sede). */
  branchId: string | null;
  role: BillingRole;
  /**
   * Unidade de cobrança resolvida — null quando o alvo é a empresa sem
   * filial sede cadastrada. Quem escreve em tabela de cobrança deve
   * exigir a unidade (`requireBillingUnit`); ler sem ela devolve vazio.
   */
  billingUnit: BillingUnit | null;
};

/**
 * Filial sede (matriz) da empresa — a filial que representa a matriz
 * quando a empresa foi cadastrada sem filial separada. Fail-open: sem
 * sede ou erro de banco, devolve null e o chamador decide (grátis no
 * portal/RADIUS, erro leigo no painel).
 */
export async function getHeadquartersBranchId(
  admin: any,
  companyId: string,
): Promise<string | null> {
  try {
    const { data, error } = await admin
      .from("branches")
      .select("id")
      .eq("company_id", companyId)
      .eq("is_headquarters", true)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error || !data) return null;
    return (data as { id: string }).id;
  } catch (error) {
    console.error("[billing-unit] headquarters branch error:", error);
    return null;
  }
}

/**
 * Resolve a unidade de cobrança de (empresa, filial?).
 * - Com `branchId`: a filial tem que pertencer à empresa — fora dela,
 *   devolve null (fail-closed: nunca resolve unidade de outra empresa).
 * - Sem `branchId`: a filial sede da empresa; null quando não há sede.
 * - Erro de banco: null (fail-open — o chamador decide).
 */
export async function resolveBillingUnit(
  admin: any,
  input: BillingUnitInput,
): Promise<BillingUnit | null> {
  if (!input.companyId) return null;
  try {
    if (input.branchId) {
      const { data, error } = await admin
        .from("branches")
        .select("id, company_id, is_headquarters")
        .eq("id", input.branchId)
        .maybeSingle();
      if (error || !data) return null;
      const row = data as { id: string; company_id: string; is_headquarters: boolean | null };
      if (row.company_id !== input.companyId) return null;
      return {
        companyId: row.company_id,
        branchId: row.id,
        isHeadquarters: row.is_headquarters === true,
      };
    }
    const headquartersBranchId = await getHeadquartersBranchId(admin, input.companyId);
    if (!headquartersBranchId) return null;
    return {
      companyId: input.companyId,
      branchId: headquartersBranchId,
      isHeadquarters: true,
    };
  } catch (error) {
    console.error("[billing-unit] resolveBillingUnit error:", error);
    return null;
  }
}

/**
 * Filtro canônico das tabelas de cobrança (`branch_pix_configs`,
 * `wifi_paid_plans`, `wifi_paid_passes`): escopo obrigatório de
 * `company_id` + `branch_id` real. Nunca NULL — a Sede chega aqui já
 * resolvida para o id da filial sede.
 */
export function applyBillingUnitFilter(query: any, unit: BillingUnitRef): any {
  return query.eq("company_id", unit.companyId).eq("branch_id", unit.branchId);
}

/**
 * Filtro canônico das tabelas do hotspot (`hotspot_configs`,
 * `hotspot_devices`): a Sede é `branch_id NULL` nelas. O ternário
 * `branchId ? eq : is(null)` vive só aqui — nenhum chamador o repete.
 */
export function applyHotspotUnitFilter(
  query: any,
  companyId: string,
  branchId: string | null,
): any {
  const scoped = query.eq("company_id", companyId);
  return branchId ? scoped.eq("branch_id", branchId) : scoped.is("branch_id", null);
}

const ROLE_PRIORITY = ["adm", "matriz", "filial", "revenda"] as const;

type UserRoleRow = {
  role: BillingRole;
  company_id: string | null;
  branch_id: string | null;
  reseller_id: string | null;
};

/**
 * Contrato único do painel (mesma regra nas duas frentes que tinham
 * `resolveScope` próprio): adm pode tudo; matriz só a própria company;
 * filial só a própria branch; revenda só empresas/filiais do próprio
 * reseller_id (o da filial, ou o da empresa quando a filial não tem um
 * próprio).
 *
 * Devolve o alvo do painel (`branchId` null = empresa) e a unidade de
 * cobrança resolvida (`billingUnit` null = empresa sem filial sede).
 * Não lança quando não há sede — quem escreve em tabela de cobrança
 * exige a unidade com `requireBillingUnit`.
 */
export async function resolveBillingScope(
  userId: string,
  target: PanelTarget,
  forbiddenMessage: string,
): Promise<BillingScope> {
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
    throw new Error(forbiddenMessage);
  }

  const billingUnit = await resolveBillingUnit(supabaseAdmin, {
    companyId,
    branchId,
  });

  return { companyId, branchId, role: primaryRole.role, billingUnit };
}

/**
 * Escrita em tabela de cobrança sem unidade resolvida não tem onde
 * gravar (branch_id NOT NULL): erro leigo pedindo a filial — a mesma
 * mensagem que o `requireBranchId` antigo mostrava.
 */
export function requireBillingUnit(scope: { billingUnit: BillingUnit | null }): BillingUnit {
  if (!scope.billingUnit) {
    throw new Error("Escolha uma filial para configurar o Recebimento Pix.");
  }
  return scope.billingUnit;
}
